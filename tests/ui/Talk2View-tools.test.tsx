/**
 * <Talk2View tools> on page load. Signed in, it sends the list to the engine.
 * Signed out it only holds it: the engine registers tools per end-user, so a
 * signed-out visitor's registration could only be refused (401), on every page
 * load. The session started for whoever arrives sends them. The handlers are
 * attached either way.
 */
import React from 'react';
import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  user: null as { id: string } | null,
  paths: [] as string[],
}));

vi.mock('../../src/client', () => ({
  T2VClient: vi.fn().mockImplementation(function () { return {
    request: vi.fn().mockImplementation(async (path: string, init?: { body?: string }) => {
      h.paths.push(path);
      if (path === '/v1/tools/register') {
        const tools = (JSON.parse(init!.body!) as { tools: { name: string }[] }).tools;
        return { registered: tools.map((t) => t.name), count: tools.length };
      }
      if (path === '/v1/config') return { default_llm_model: null, default_stt_model: null, default_image_model: null, system_prompt: null };
      if (path === '/v1/models') return { object: 'list', data: [] };
      return { data: [] };
    }),
    streamRequest: vi.fn(),
    uploadRequest: vi.fn(),
  }; }),
}));
vi.mock('../../src/auth', () => ({
  T2VAuth: vi.fn().mockImplementation(function () { return {
    onAuthStateChange: vi.fn().mockReturnValue(() => {}),
    getUser: vi.fn(() => h.user),
    startAnonymous: vi.fn().mockResolvedValue(null),
    isAnonymous: vi.fn().mockReturnValue(false),
    isAuthenticated: vi.fn(() => h.user !== null),
    listen: vi.fn(),
    destroy: vi.fn(),
  }; }),
}));

import { Talk2View as Talk2ViewProvider } from '../../src/ui';
import { useTalk2View } from '../../src/ui/context';
import type { Talk2View } from '../../src/index';
import type { ClientTool } from '../../src/types';

const tools: ClientTool[] = [
  {
    name: 'get_time',
    description: 'The time',
    parameters: { type: 'object', properties: {} },
    execute: async () => '10:00',
  },
];

let client: Talk2View;
function Grab() {
  client = useTalk2View().t2v;
  return null;
}

async function renderProvider() {
  render(
    <Talk2ViewProvider partnerKey="pk_test_x" tools={tools}>
      <Grab />
    </Talk2ViewProvider>,
  );
  await waitFor(() => expect(client).toBeDefined());
}

const registrations = () => h.paths.filter((p) => p === '/v1/tools/register').length;

beforeEach(() => {
  localStorage.clear();
  h.paths = [];
});

describe('<Talk2View tools> on page load', () => {
  it('sends the tools when someone is signed in', async () => {
    h.user = { id: 'u1' };
    await renderProvider();
    await waitFor(() => expect(registrations()).toBe(1));
    expect(client.tools.hasHandler('get_time')).toBe(true);
  });

  it('holds them, sends nothing and still attaches the handlers when nobody is signed in', async () => {
    h.user = null;
    await renderProvider();
    await waitFor(() => expect(client.tools.getRegistered().map((t) => t.name)).toEqual(['get_time']));
    expect(registrations()).toBe(0);
    expect(client.tools.hasHandler('get_time')).toBe(true);
    await expect(client.tools.executeToolCall('get_time', {})).resolves.toMatchObject({ result: '10:00', isError: false });
  });
});
