/**
 * A new session's tools and skills go in parallel with the session request,
 * and a list the engine already holds on that same session, for the same
 * end-user, is not sent again.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  user: { id: 'u1' } as { id: string } | null,
  calls: [] as { path: string; method?: string; body?: unknown }[],
  sessionIds: [] as string[],
  /** While set, the session request waits on it. */
  sessionGate: null as null | Promise<void>,
  /** Paths whose next request fails. */
  failing: new Set<string>(),
  /** While set, a DELETE waits on it. */
  deleteGate: null as null | Promise<void>,
}));

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  return { promise, release };
}

vi.mock('../../src/client', () => ({
  T2VClient: vi.fn().mockImplementation(function () {
    return {
      request: vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
        h.calls.push({ path, method: init?.method, body: init?.body ? JSON.parse(init.body) : undefined });
        if (h.failing.delete(path)) throw new Error('network');
        if (path === '/v1/sessions') {
          if (h.sessionGate) await h.sessionGate;
          return { session_id: h.sessionIds.shift() ?? 's1', thread_id: 'th', model: 'm' };
        }
        if (init?.method === 'DELETE') {
          if (h.deleteGate) await h.deleteGate;
          return {};
        }
        if (path === '/v1/tools/register') {
          const tools = (JSON.parse(init!.body!) as { tools: { name: string }[] }).tools;
          return { registered: tools.map((t) => t.name), count: tools.length };
        }
        if (path === '/v1/skills/register') return { registered: [], count: 0 };
        return {};
      }),
      streamRequest: vi.fn(),
    };
  }),
}));

vi.mock('../../src/auth', () => ({
  T2VAuth: vi.fn().mockImplementation(function () {
    return {
      onAuthStateChange: vi.fn(() => () => {}),
      getUser: vi.fn(() => h.user),
      isAnonymous: vi.fn().mockReturnValue(false),
      signingOut: false,
    };
  }),
}));

import { Talk2View } from '../../src/index.js';
import type { ClientToolSchema, UserSkill } from '../../src/types';

const TOOL: ClientToolSchema = {
  name: 'zoom_in',
  description: 'Zoom in',
  parameters: { type: 'object', properties: {} },
};
const SKILL: UserSkill = { name: 'style', description: 'House style', content: '# Style' };

const failNext = (path: string) => h.failing.add(path);
const posts = (path: string) => h.calls.filter((c) => c.path === path);
const toolPosts = () => posts('/v1/tools/register').length;
const skillPosts = () => posts('/v1/skills/register').length;

async function client(): Promise<Talk2View> {
  const t2v = new Talk2View({ partnerKey: 'pk_test', baseUrl: 'http://localhost' });
  t2v.tools.handle('zoom_in', async () => 'ok');
  await t2v.tools.register([TOOL]);
  await t2v.skills.register([SKILL]);
  h.calls.length = 0;
  return t2v;
}

type VoiceDeps = { ensureSession: () => Promise<boolean> };
const voiceDeps = (t2v: Talk2View): VoiceDeps =>
  (t2v.voice as unknown as { deps?: VoiceDeps; options?: VoiceDeps }).deps ??
  (t2v.voice as unknown as { options: VoiceDeps }).options;

beforeEach(() => {
  h.user = { id: 'u1' };
  h.calls.length = 0;
  h.sessionIds = [];
  h.sessionGate = null;
  h.deleteGate = null;
  h.failing.clear();
});

describe('createSession', () => {
  it('sends tools and skills in parallel with the session request', async () => {
    const t2v = await client();
    const gate = deferred();
    h.sessionGate = gate.promise;
    const created = t2v.createSession();
    // Both go out while the session request is still unanswered.
    await vi.waitFor(() => expect(toolPosts()).toBe(1));
    expect(skillPosts()).toBe(1);
    expect(posts('/v1/sessions')).toHaveLength(1);
    gate.release();
    await expect(created).resolves.toMatchObject({ id: 's1' });
  });

  it('does not resend an unchanged list to the session that already holds it', async () => {
    const t2v = await client();
    await t2v.createSession(); // sent, and recorded as held on s1
    h.calls.length = 0;
    await t2v.createSession(); // the engine answers with the same session
    expect(posts('/v1/sessions')).toHaveLength(1);
    expect(toolPosts()).toBe(0);
    expect(skillPosts()).toBe(0);
  });

  it('still tells session-create listeners the tool names when it skips', async () => {
    const t2v = await client();
    await t2v.createSession();
    const listener = vi.fn();
    t2v.onSessionCreate(listener);
    await t2v.createSession();
    expect(toolPosts()).toBe(1); // only the first
    expect(listener).toHaveBeenCalledWith(['zoom_in']);
  });

  it('a changed list goes out when registered, and is then held on the session', async () => {
    const t2v = await client();
    await t2v.createSession();
    h.calls.length = 0;
    await t2v.tools.register([TOOL, { ...TOOL, name: 'zoom_out' }]);
    expect(toolPosts()).toBe(1); // sent to the current session
    await t2v.createSession();
    expect(toolPosts()).toBe(1); // not again
  });

  it('sends again when the tools changed but the engine never accepted them', async () => {
    const t2v = await client();
    await t2v.createSession();
    failNext('/v1/tools/register');
    await expect(t2v.tools.register([TOOL, { ...TOOL, name: 'zoom_out' }])).rejects.toThrow('network');
    h.calls.length = 0;
    await t2v.createSession();
    expect(toolPosts()).toBe(1);
    expect(skillPosts()).toBe(0); // the skills did not change
  });

  it('sends again for a different end-user', async () => {
    const t2v = await client();
    await t2v.createSession();
    h.user = { id: 'u2' };
    h.calls.length = 0;
    await t2v.createSession();
    expect(toolPosts()).toBe(1);
    expect(skillPosts()).toBe(1);
  });

  it('sends again when the engine answers with a different session', async () => {
    const t2v = await client();
    h.sessionIds = ['s1', 's2'];
    await t2v.createSession();
    h.calls.length = 0;
    await t2v.createSession(); // s1 was lost on the engine side
    expect(toolPosts()).toBe(1);
    expect(skillPosts()).toBe(1);
    // Waited for the id, then sent: after the session request.
    const order = h.calls.map((c) => c.path);
    expect(order.indexOf('/v1/sessions')).toBeLessThan(order.indexOf('/v1/tools/register'));
  });

  it('a list registered before any session (page load) is sent again, in parallel', async () => {
    const t2v = await client(); // registered with no session known
    const gate = deferred();
    h.sessionGate = gate.promise;
    const created = t2v.createSession();
    await vi.waitFor(() => expect(toolPosts()).toBe(1));
    gate.release();
    await created;
  });

  it('after clearSession(), waits for the DELETE and sends without checking', async () => {
    const t2v = await client();
    await t2v.createSession();
    const gate = deferred();
    h.deleteGate = gate.promise;
    t2v.clearSession();
    h.calls.length = 0;
    h.sessionIds = ['s2'];
    const created = t2v.createSession();
    await new Promise((r) => setTimeout(r, 10));
    expect(posts('/v1/sessions')).toHaveLength(0); // held behind the DELETE
    gate.release();
    await created;
    expect(toolPosts()).toBe(1);
    expect(skillPosts()).toBe(1);
  });

  it('a failed registration is sent again next time', async () => {
    const t2v = await client();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    failNext('/v1/tools/register');
    await t2v.createSession(); // the failure is logged, not thrown
    expect(warn).toHaveBeenCalled();
    h.calls.length = 0;
    await t2v.createSession();
    expect(toolPosts()).toBe(1);
    warn.mockRestore();
  });
});

describe('skills.register', () => {
  it('sends nothing for an empty list while nothing was registered', async () => {
    const t2v = new Talk2View({ partnerKey: 'pk_test', baseUrl: 'http://localhost' });
    await expect(t2v.skills.register([])).resolves.toEqual({ registered: [], count: 0 });
    expect(skillPosts()).toBe(0);
  });

  it('still sends an empty list after a non-empty one', async () => {
    const t2v = new Talk2View({ partnerKey: 'pk_test', baseUrl: 'http://localhost' });
    await t2v.skills.register([SKILL]);
    await t2v.skills.register([]);
    expect(skillPosts()).toBe(2);
  });

  it('an explicit register() always sends, even an unchanged list', async () => {
    const t2v = await client();
    await t2v.tools.register([TOOL]);
    await t2v.skills.register([SKILL]);
    expect(toolPosts()).toBe(1);
    expect(skillPosts()).toBe(1);
  });
});

describe('a voice call', () => {
  it('does not re-register tools the chat session already holds', async () => {
    const t2v = await client();
    await t2v.createSession();
    vi.spyOn(t2v, 'ensureSession').mockResolvedValue(true);
    h.calls.length = 0;
    await expect(voiceDeps(t2v).ensureSession()).resolves.toBe(true);
    expect(toolPosts()).toBe(0);
  });

  it('registers them when there is no chat session yet', async () => {
    const t2v = await client();
    vi.spyOn(t2v, 'ensureSession').mockResolvedValue(true);
    await voiceDeps(t2v).ensureSession();
    expect(toolPosts()).toBe(1);
  });
});

describe('tools held while nobody is signed in', () => {
  // The chat components hold a signed-out visitor's tools with keep() and send
  // nothing: the engine registers tools per end-user, so it could only refuse.
  // Whoever arrives next (a guest, or an account) gets them from the session.
  async function signedOutPage(): Promise<Talk2View> {
    h.user = null;
    const t2v = new Talk2View({ partnerKey: 'pk_test', baseUrl: 'http://localhost' });
    t2v.tools.keep([{ ...TOOL, execute: async () => 'zoomed' }]);
    return t2v;
  }

  it('sends nothing on page load', async () => {
    await signedOutPage();
    expect(toolPosts()).toBe(0);
  });

  it("go out with the guest's first chat session, and their handlers run", async () => {
    const t2v = await signedOutPage();
    h.user = { id: 'guest-1' }; // the guest a first message starts
    await t2v.createSession();
    expect(toolPosts()).toBe(1);
    expect(posts('/v1/tools/register')[0]!.body).toEqual({ tools: [expect.objectContaining({ name: 'zoom_in' })] });
    await expect(t2v.tools.executeToolCall('zoom_in', {})).resolves.toMatchObject({ result: 'zoomed', isError: false });
  });

  it("go out for the guest a voice call starts", async () => {
    const t2v = await signedOutPage();
    vi.spyOn(t2v, 'ensureSession').mockImplementation(async () => {
      h.user = { id: 'guest-1' };
      return true;
    });
    await expect(voiceDeps(t2v).ensureSession()).resolves.toBe(true);
    expect(toolPosts()).toBe(1);
    expect(posts('/v1/tools/register')[0]!.body).toEqual({ tools: [expect.objectContaining({ name: 'zoom_in' })] });
  });
});
