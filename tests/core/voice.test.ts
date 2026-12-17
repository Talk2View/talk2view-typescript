import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { T2VVoiceController as T2VVoice, VOICE_MODEL_NAMES, couldNotConnectNote, type T2VVoiceDeps, type VoiceLibs } from '../../src/voice.js';
import { T2VSession } from '../../src/sessions.js';
import type { T2VClient } from '../../src/client.js';
import type { T2VTools } from '../../src/tools.js';
import type { ElevenLabsLibs } from '../../src/voice-elevenlabs.js';
import type {
  ChatCompletionChunk,
  ElevenLabsCallInfo,
  HumanDecision,
  PermissionCheckResult,
  VoiceModelId,
  VoiceState,
} from '../../src/types.js';

type Callbacks = Record<string, (...args: any[]) => void>;

class FakeTransport {
  /** Mirrors the 1.10.8 transport's public retry field (default 3). */
  maxReconnectionAttempts = 3;
  /** Settable before connect(), like the real transport's setter. */
  iceServers: RTCIceServer[];
  constructor(public opts: { iceServers: RTCIceServer[] }) {
    this.iceServers = opts.iceServers;
  }
}

class FakePipecatClient {
  static instances: FakePipecatClient[] = [];
  sent: Array<{ type: string; data: unknown }> = [];
  connectParams: any;
  disconnected = 0;
  /** Hang-ups that landed before the devices were ready, and so did nothing. */
  ignoredDisconnects = 0;
  /** True from a completed connect() until an effective disconnect(): the mic is streaming. */
  live = false;
  private devicesReady = false;
  /** The microphone track is live: from initDevices() until it is stopped or the call disconnects. */
  micOpen = false;
  micStops = 0;
  private aborted = false;
  static failConnectWith: Error | null = null;
  /**
   * When set, connect() waits on it first: `initDevices()`, the browser's
   * microphone prompt. Like the pinned client-js 1.13.1, that runs BEFORE
   * `Transport.connect()` creates its AbortController or peer connection, so a
   * disconnect() in that window finds nothing to cancel.
   */
  static deviceGate: Promise<void> | null = null;
  /** When set, connect() waits on it after the devices (a slow ICE/offer exchange). */
  static connectGate: Promise<void> | null = null;
  /** When set, connect() resolves only after it, past onConnected (the bot's ready signal). */
  static botReadyGate: Promise<void> | null = null;
  retriesDuringConnect: number | undefined;
  constructor(public opts: { transport: unknown; enableMic: boolean; enableCam: boolean; callbacks: Callbacks }) {
    FakePipecatClient.instances.push(this);
  }
  get callbacks(): Callbacks {
    return this.opts.callbacks;
  }
  async initDevices(): Promise<void> {
    if (FakePipecatClient.deviceGate) await FakePipecatClient.deviceGate;
    this.devicesReady = true;
    this.micOpen = true;
  }
  tracks(): { local: { audio: MediaStreamTrack | null } } {
    const stop = () => {
      this.micOpen = false;
      this.micStops += 1;
    };
    return { local: { audio: this.micOpen ? ({ stop } as unknown as MediaStreamTrack) : null } };
  }
  async connect(params: unknown): Promise<void> {
    this.connectParams = params;
    this.retriesDuringConnect = (this.opts.transport as FakeTransport).maxReconnectionAttempts;
    // Like client-js: connect() opens the devices only if nobody has yet.
    if (!this.devicesReady) await this.initDevices();
    if (FakePipecatClient.connectGate) await FakePipecatClient.connectGate;
    if (FakePipecatClient.failConnectWith) {
      // Like the real transport: stop(error) fires onDisconnected, then connect() rejects.
      this.callbacks.onDisconnected?.();
      throw FakePipecatClient.failConnectWith;
    }
    // Aborted mid-offer: the transport's _connect() returns without connecting.
    if (this.aborted) return;
    this.live = true;
    this.callbacks.onConnected?.();
    if (FakePipecatClient.botReadyGate) await FakePipecatClient.botReadyGate;
  }
  async disconnect(): Promise<void> {
    if (this.connectParams === undefined || !this.devicesReady) {
      // No transport session yet (never connected, or still inside connect()'s
      // device step): the real stop() returns early. Nothing is cancelled and
      // the microphone is NOT released; the controller must stop the track.
      this.ignoredDisconnects += 1;
      return;
    }
    this.aborted = true;
    this.disconnected += 1;
    this.live = false;
    this.micOpen = false; // a real disconnect releases the devices
    this.callbacks.onDisconnected?.();
  }
  sendClientMessage(type: string, data?: unknown): void {
    this.sent.push({ type, data });
  }
  server(msg: unknown): Promise<void> {
    this.callbacks.onServerMessage?.(msg);
    return new Promise((r) => setTimeout(r, 0));
  }
}

const MINT = {
  voice_model: 'gemini-live',
  note: null,
  ticket: 't'.repeat(43),
  voice_url: 'https://engine.test/v1/voice/offer',
  session_id: 's1',
  ice_servers: [{ urls: ['stun:stun.test:3478'] }, { urls: ['turn:t.test'], username: 'u', credential: 'c' }],
  expires_in: 60,
  model: 'gemini-3.8-live',
  elevenlabs: null,
};

const EL: ElevenLabsCallInfo = {
  token: 'tok',
  conversation_id: 'conv_1',
  agent_id: 'ag',
  time_limit_seconds: 60,
  capabilities: [{ name: 'paint', description: 'Paints' }],
  budget_notice: 'NOTICE',
  greeting: 'Hi! What can I help you with?',
  language: 'fr',
};

/** The engine picked ElevenLabs: the mint carries a conversation token, no ticket. */
const MINT_EL = {
  ...MINT,
  voice_model: 'elevenlabs',
  ticket: undefined,
  voice_url: undefined,
  ice_servers: undefined,
  elevenlabs: EL,
};

function world(overrides: Partial<T2VVoiceDeps> = {}) {
  FakePipecatClient.instances = [];
  FakePipecatClient.failConnectWith = null;
  FakePipecatClient.connectGate = null;
  FakePipecatClient.deviceGate = null;
  FakePipecatClient.botReadyGate = null;
  const libs: VoiceLibs = { PipecatClient: FakePipecatClient as any, SmallWebRTCTransport: FakeTransport as any };
  const permission: { result: PermissionCheckResult } = { result: { action: 'allow' } };
  const executed: Array<{ name: string; args: Record<string, unknown> }> = [];
  const deps: T2VVoiceDeps = {
    request: vi.fn(async () => MINT) as unknown as T2VVoiceDeps['request'],
    ensureSession: vi.fn(async () => true),
    getValidAccessToken: vi.fn(async () => 'jwt-1'),
    tools: {
      checkPermission: vi.fn(async () => permission.result),
      executeToolCall: vi.fn(async (name: string, args: Record<string, unknown>) => {
        executed.push({ name, args });
        return { result: '{"ok":true}', isError: false };
      }),
      getDescription: () => 'Changes the page background',
    } as unknown as T2VVoiceDeps['tools'],
    partnerKey: 'pk_test_x',
    loadLibs: async () => libs,
    attachAudio: vi.fn(),
    approvalTimeoutMs: 30,
    // jsdom has a navigator.language: the mint sends a language only when a test gives one.
    language: () => '',
    sessionFor: vi.fn() as unknown as T2VVoiceDeps['sessionFor'],
    ...overrides,
  };
  const voice = new T2VVoice(deps);
  const states: VoiceState[] = [];
  voice.on('stateChange', (s) => states.push(s));
  return { voice, deps, states, permission, executed, client: () => FakePipecatClient.instances[0]! };
}

describe('T2VVoice.start', () => {
  it("sends the integrator's page instructions with the session, as the chat sends its systemPrompt", async () => {
    const w = world();
    await w.voice.start({ systemPrompt: 'Update the study list table.' });
    expect(w.deps.request).toHaveBeenCalledWith('/v1/voice/sessions', {
      method: 'POST',
      body: JSON.stringify({ system_prompt: 'Update the study list table.', voice_models: ['gemini-live', 'elevenlabs', 'elevenlabs-medical', 'elevenlabs-medical-live', 'gemini-live-duplex'] }),
    });
  });

  it('sends no system prompt without one, or with a blank one', async () => {
    const w = world();
    await w.voice.start({ systemPrompt: '   ' });
    expect(w.deps.request).toHaveBeenCalledWith('/v1/voice/sessions', {
      method: 'POST',
      body: JSON.stringify({ voice_models: ['gemini-live', 'elevenlabs', 'elevenlabs-medical', 'elevenlabs-medical-live', 'gemini-live-duplex'] }),
    });
  });

  it('mints, lazy-loads, connects with the ticket and credentials, and listens', async () => {
    const w = world();
    await w.voice.start();
    expect(w.deps.ensureSession).toHaveBeenCalledOnce();
    expect(w.deps.request).toHaveBeenCalledWith('/v1/voice/sessions', {
      method: 'POST',
      body: JSON.stringify({ voice_models: ['gemini-live', 'elevenlabs', 'elevenlabs-medical', 'elevenlabs-medical-live', 'gemini-live-duplex'] }),
    });
    const c = w.client();
    expect((c.opts.transport as FakeTransport).iceServers).toEqual([
      { urls: ['stun:stun.test:3478'] },
      { urls: ['turn:t.test'], username: 'u', credential: 'c' },
    ]);
    expect(c.opts.enableMic).toBe(true);
    expect(c.connectParams).toEqual({
      webrtcRequestParams: {
        endpoint: MINT.voice_url,
        requestData: { ticket: MINT.ticket, partner_key: 'pk_test_x', access_token: 'jwt-1' },
      },
    });
    expect(w.states).toEqual(['connecting', 'listening']);
    expect(w.voice.state).toBe('listening');
  });

  it('is a no-op while connecting or listening', async () => {
    const w = world();
    await w.voice.start();
    await w.voice.start();
    expect(w.deps.request).toHaveBeenCalledTimes(1);
  });

  it('test_start_surfaces_engine_error_types', async () => {
    const err = Object.assign(new Error('Voice is not enabled'), { type: 'voice_disabled' });
    const w = world({ request: vi.fn(async () => { throw err; }) as unknown as T2VVoiceDeps['request'] });
    const errors: unknown[] = [];
    w.voice.on('error', (e) => errors.push(e));
    await expect(w.voice.start()).rejects.toBe(err);
    expect(errors).toEqual([{ type: 'voice_disabled', message: 'Voice is not enabled' }]);
    expect(w.voice.state).toBe('error');
    // Built before the mint (the mic opens first) but never connected, and its mic is released.
    expect(FakePipecatClient.instances.every((c) => c.connectParams === undefined && !c.micOpen)).toBe(true);
  });

  it('refuses without a session or a token', async () => {
    const a = world({ ensureSession: vi.fn(async () => false) });
    await expect(a.voice.start()).rejects.toMatchObject({ type: 'account_required' });
    const b = world({ getValidAccessToken: vi.fn(async () => null) });
    await expect(b.voice.start()).rejects.toMatchObject({ type: 'auth_expired' });
  });

  it('a failed connect cleans up and reports transport_error, never an ending', async () => {
    const w = world();
    const log: unknown[] = [];
    w.voice.on('stateChange', (s) => log.push(['state', s]));
    w.voice.on('error', (e) => log.push(['error', e]));
    w.voice.on('ended', (r) => log.push(['ended', r]));
    FakePipecatClient.failConnectWith = new Error('ICE failed');
    await expect(w.voice.start()).rejects.toMatchObject({ type: 'transport_error', message: 'ICE failed' });
    expect(log).toEqual([
      ['state', 'connecting'],
      ['error', { type: 'transport_error', message: 'ICE failed' }],
      ['state', 'error'],
    ]);
    expect(w.voice.state).toBe('error');
    expect(w.client().disconnected).toBe(1);
  });

  it('allows no offer retries until connected, then restores them', async () => {
    const w = world();
    await w.voice.start();
    expect(w.client().retriesDuringConnect).toBe(0);
    expect((w.client().opts.transport as FakeTransport).maxReconnectionAttempts).toBe(3);
  });

  it('attaches the bot audio track, never the local one', async () => {
    const w = world();
    await w.voice.start();
    const track = { kind: 'audio' } as MediaStreamTrack;
    w.client().callbacks.onTrackStarted?.(track, { local: true });
    w.client().callbacks.onTrackStarted?.(track, { local: false });
    expect(w.deps.attachAudio).toHaveBeenCalledTimes(1);
  });
});

describe('T2VVoice.start: the voice model', () => {
  it('mint sends every voice model and the browser language', async () => {
    const w = world({ language: () => 'fr-CA' });
    await w.voice.start({ systemPrompt: 'Page' });
    expect(w.deps.request).toHaveBeenCalledWith('/v1/voice/sessions', {
      method: 'POST',
      body: JSON.stringify({ system_prompt: 'Page', voice_models: ['gemini-live', 'elevenlabs', 'elevenlabs-medical', 'elevenlabs-medical-live', 'gemini-live-duplex'], language: 'fr-CA' }),
    });
  });

  it("leaves out a language longer than the engine's 35 characters, so the mint is not refused", async () => {
    const w = world({ language: () => 'x'.repeat(36) });
    await w.voice.start();
    expect(w.deps.request).toHaveBeenCalledWith('/v1/voice/sessions', {
      method: 'POST',
      body: JSON.stringify({ voice_models: ['gemini-live', 'elevenlabs', 'elevenlabs-medical', 'elevenlabs-medical-live', 'gemini-live-duplex'] }),
    });
    expect(w.voice.state).toBe('listening');
  });

  it('sends a language of exactly 35 characters as is', async () => {
    const language = 'x'.repeat(35);
    const w = world({ language: () => language });
    await w.voice.start();
    expect(w.deps.request).toHaveBeenCalledWith('/v1/voice/sessions', {
      method: 'POST',
      body: JSON.stringify({ voice_models: ['gemini-live', 'elevenlabs', 'elevenlabs-medical', 'elevenlabs-medical-live', 'gemini-live-duplex'], language }),
    });
  });

  it('asks the engine for every voice model', async () => {
    const w = world();
    await w.voice.start();
    const body = JSON.parse((w.deps.request as any).mock.calls[0][1].body);
    expect(body.voice_models).toEqual(['gemini-live', 'elevenlabs', 'elevenlabs-medical', 'elevenlabs-medical-live', 'gemini-live-duplex']);
  });

  it('an elevenlabs-medical mint takes the Pipecat path and reports its voice model', async () => {
    const loadElevenLabs = vi.fn();
    const medical = { ...MINT, voice_model: 'elevenlabs-medical', model: 'gemini-3.1-flash-lite' };
    const w = world({ loadElevenLabs, request: vi.fn(async () => medical) as unknown as T2VVoiceDeps['request'] });
    const started: unknown[] = [];
    w.voice.on('callStarted', (c) => started.push(c));
    await w.voice.start();
    expect(w.client().connectParams).toEqual({
      webrtcRequestParams: {
        endpoint: MINT.voice_url,
        requestData: { ticket: MINT.ticket, partner_key: 'pk_test_x', access_token: 'jwt-1' },
      },
    });
    expect(loadElevenLabs).not.toHaveBeenCalled();
    expect(started).toEqual([{ voiceModel: 'elevenlabs-medical', greeting: null }]);
  });

  it('a gemini-live-duplex mint takes the Pipecat path and reports its voice model', async () => {
    const loadElevenLabs = vi.fn();
    const duplex = { ...MINT, voice_model: 'gemini-live-duplex' };
    const w = world({ loadElevenLabs, request: vi.fn(async () => duplex) as unknown as T2VVoiceDeps['request'] });
    const started: unknown[] = [];
    w.voice.on('callStarted', (c) => started.push(c));
    await w.voice.start();
    expect(w.client().connectParams).toEqual({
      webrtcRequestParams: {
        endpoint: MINT.voice_url,
        requestData: { ticket: MINT.ticket, partner_key: 'pk_test_x', access_token: 'jwt-1' },
      },
    });
    expect(loadElevenLabs).not.toHaveBeenCalled();
    expect(started).toEqual([{ voiceModel: 'gemini-live-duplex', greeting: null }]);
    expect(VOICE_MODEL_NAMES['gemini-live-duplex']).toBe('Gemini Live Duplex');
  });

  it('a medical call that cannot connect reports the error and does not mint again', async () => {
    // The engine has no automatic fallback for it (503 voice_model_unavailable): the call fails.
    const medical = { ...MINT, voice_model: 'elevenlabs-medical' };
    const request = vi.fn(async () => medical);
    const w = world({ request: request as unknown as T2VVoiceDeps['request'] });
    const notes: unknown[] = [];
    w.voice.on('note', (n) => notes.push(n));
    FakePipecatClient.failConnectWith = Object.assign(new Error('voice_model_unavailable'), { type: 'voice_model_unavailable' });
    await expect(w.voice.start()).rejects.toMatchObject({ type: 'voice_model_unavailable' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(notes).toEqual([]);
    expect(w.voice.state).toBe('error');
  });

  it('gemini live path is unchanged when the engine picks it', async () => {
    const loadElevenLabs = vi.fn();
    const w = world({ loadElevenLabs });
    const started: unknown[] = [];
    w.voice.on('callStarted', (c) => started.push(c));
    await w.voice.start();
    expect(w.client().connectParams).toEqual({
      webrtcRequestParams: {
        endpoint: MINT.voice_url,
        requestData: { ticket: MINT.ticket, partner_key: 'pk_test_x', access_token: 'jwt-1' },
      },
    });
    expect(loadElevenLabs).not.toHaveBeenCalled();
    expect(started).toEqual([{ voiceModel: 'gemini-live', greeting: null }]);
  });

  it("an old engine's mint (no voice_model, note or elevenlabs) still connects to Gemini Live", async () => {
    // What the engine answered before voice models: the deploy-order and rollback case.
    const oldMint = {
      ticket: MINT.ticket,
      voice_url: MINT.voice_url,
      session_id: MINT.session_id,
      ice_servers: MINT.ice_servers,
      expires_in: MINT.expires_in,
      model: MINT.model,
    };
    const w = world({ request: vi.fn(async () => oldMint) as unknown as T2VVoiceDeps['request'] });
    const notes: unknown[] = [];
    const started: unknown[] = [];
    w.voice.on('note', (n) => notes.push(n));
    w.voice.on('callStarted', (c) => started.push(c));
    await w.voice.start();
    expect((w.client().opts.transport as FakeTransport).iceServers).toEqual(MINT.ice_servers);
    expect(w.client().connectParams).toEqual({
      webrtcRequestParams: {
        endpoint: MINT.voice_url,
        requestData: { ticket: MINT.ticket, partner_key: 'pk_test_x', access_token: 'jwt-1' },
      },
    });
    expect(w.states).toEqual(['connecting', 'listening']);
    expect(notes).toEqual([]);
    expect(started).toEqual([{ voiceModel: 'gemini-live', greeting: null }]);
  });

  it('note is emitted once at the start', async () => {
    const note = 'Using Gemini Live — this app doesn’t offer ElevenLabs.';
    const w = world({ request: vi.fn(async () => ({ ...MINT, note })) as unknown as T2VVoiceDeps['request'] });
    const log: unknown[] = [];
    w.voice.on('note', (n) => log.push(['note', n]));
    w.voice.on('stateChange', (s) => log.push(['state', s]));
    await w.voice.start();
    expect(log).toEqual([['state', 'connecting'], ['note', note], ['state', 'listening']]);
  });

  it('voice_model_unavailable shows the no-voice message', async () => {
    const err = Object.assign(new Error('HTTP 403'), { type: 'voice_model_unavailable', status: 403 });
    const w = world({ request: vi.fn(async () => { throw err; }) as unknown as T2VVoiceDeps['request'] });
    const errors: unknown[] = [];
    w.voice.on('error', (e) => errors.push(e));
    await expect(w.voice.start()).rejects.toMatchObject({ type: 'voice_model_unavailable' });
    expect(errors).toEqual([{ type: 'voice_model_unavailable', message: 'Voice isn’t available right now.' }]);
    expect(w.voice.state).toBe('error');
  });

  it("names both voice models in the could-not-connect note, in the engine's words", () => {
    expect(couldNotConnectNote('gemini-live', 'elevenlabs')).toBe('Using Gemini Live — ElevenLabs couldn’t connect.');
    expect(couldNotConnectNote('gemini-live', 'elevenlabs-medical-live')).toBe('Using Gemini Live — ElevenLabs Medical Live couldn’t connect.');
    expect(VOICE_MODEL_NAMES['elevenlabs-medical-live']).toBe('ElevenLabs Medical Live');
  });
});

describe('T2VVoice.stop and endings', () => {
  it('stop disconnects and ends with "stopped"', async () => {
    const w = world();
    const ended: unknown[] = [];
    w.voice.on('ended', (r) => ended.push(r));
    await w.voice.start();
    await w.voice.stop();
    expect(w.client().disconnected).toBe(1);
    expect(ended).toEqual(['stopped']);
    expect(w.voice.state).toBe('ended');
    await w.voice.stop(); // idempotent
  });

  it('a server-side end is surfaced with its reason', async () => {
    const w = world();
    const ended: unknown[] = [];
    w.voice.on('ended', (r) => ended.push(r));
    await w.voice.start();
    await w.client().server({ type: 't2v-call-ended', reason: 'session_cap' });
    expect(ended).toEqual(['session_cap']);
    expect(w.voice.state).toBe('ended');
  });

  it('test_call_ended_budget_maps_to_error', async () => {
    const w = world();
    const errors: unknown[] = [];
    w.voice.on('error', (e) => errors.push(e));
    await w.voice.start();
    await w.client().server({ type: 't2v-call-ended', reason: 'budget_exhausted' });
    expect(errors).toEqual([{ type: 'insufficient_credit', message: expect.stringMatching(/credit/i) }]);
  });

  it('can start again after an end', async () => {
    const w = world();
    await w.voice.start();
    await w.voice.stop();
    await w.voice.start();
    expect(FakePipecatClient.instances).toHaveLength(2);
    expect(w.voice.state).toBe('listening');
  });
});

describe('bundle boundary', () => {
  it('imports the Pipecat client libraries only through import()', () => {
    const source = readFileSync(join(process.cwd(), 'src/voice.ts'), 'utf8');
    expect(source).not.toMatch(/^import .* from '@pipecat-ai/m);
    expect(source).toMatch(/import\('@pipecat-ai\/client-js'\)/);
    expect(source).toMatch(/import\('@pipecat-ai\/small-webrtc-transport'\)/);
  });

  it('imports the ElevenLabs client library only through import(), and its module only on an ElevenLabs call', () => {
    // Relative paths: read from the working directory, the repo root, as above.
    const call = readFileSync('src/voice-elevenlabs.ts', 'utf8');
    expect(call).not.toMatch(/from '@elevenlabs\/client'/);
    expect(call).toMatch(/import\('@elevenlabs\/client'\)/);
    const controller = readFileSync('src/voice.ts', 'utf8');
    expect(controller).not.toMatch(/from '\.\/voice-elevenlabs\.js'/);
    expect(controller).toMatch(/import\('\.\/voice-elevenlabs\.js'\)/);
    // The module itself, not only its types: the call is loaded with an awaited import().
    expect(controller).toMatch(/await import\('\.\/voice-elevenlabs\.js'\)/);
    // The voice turn runner comes with that module: a Gemini Live call never loads it.
    const turnImports: string[] = controller.match(/^(?:import|export)\b[^;]*from '\.\/voice-turn\.js'/gm) ?? [];
    expect(turnImports.filter((statement) => !statement.startsWith('import type '))).toEqual([]);
  });
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('stop() during start()', () => {
  it('during the mint: never connects, ends "stopped"', async () => {
    const mint = deferred<typeof MINT>();
    const w = world({ request: vi.fn(() => mint.promise) as unknown as T2VVoiceDeps['request'] });
    const ended: unknown[] = [];
    w.voice.on('ended', (r) => ended.push(r));
    const starting = w.voice.start();
    await tick();
    await w.voice.stop();
    mint.resolve(MINT);
    await starting;
    // Built before the mint (the mic opens first) but never connected, and its mic is released.
    expect(FakePipecatClient.instances.every((c) => c.connectParams === undefined && !c.micOpen)).toBe(true);
    expect(w.voice.state).toBe('ended');
    expect(w.states).toEqual(['connecting', 'ended']);
    expect(ended).toEqual(['stopped']);
  });

  it('during the library load: never connects, ends "stopped"', async () => {
    const libs = deferred<VoiceLibs>();
    const w = world({ loadLibs: () => libs.promise });
    const starting = w.voice.start();
    await tick();
    await w.voice.stop();
    libs.resolve({ PipecatClient: FakePipecatClient as any, SmallWebRTCTransport: FakeTransport as any });
    await starting;
    expect(FakePipecatClient.instances).toHaveLength(0);
    expect(w.deps.request).not.toHaveBeenCalled(); // no ticket was minted for it
    expect(w.voice.state).toBe('ended');
  });

  it('during the offer exchange: disconnects the client and never listens', async () => {
    const w = world();
    const gate = deferred<void>();
    FakePipecatClient.connectGate = gate.promise; // devices are ready; the offer is in flight
    const ended: unknown[] = [];
    w.voice.on('ended', (r) => ended.push(r));
    const starting = w.voice.start();
    await tick();
    expect(FakePipecatClient.instances).toHaveLength(1);
    await w.voice.stop();
    await starting; // resolves although connect() is still pending
    expect(w.client().disconnected).toBe(1);
    expect(w.voice.state).toBe('ended');
    gate.resolve(); // the transport finishes late: its onConnected is stale
    await tick();
    expect(w.client().live).toBe(false);
    expect(w.voice.state).toBe('ended');
    expect(w.states).toEqual(['connecting', 'ended']);
    expect(ended).toEqual(['stopped']);
  });

  it('during the microphone prompt: no ticket is spent, and the mic the late answer opens is released', async () => {
    const w = world();
    const prompt = deferred<void>();
    FakePipecatClient.deviceGate = prompt.promise; // the browser is asking for the mic
    const ended: unknown[] = [];
    w.voice.on('ended', (r) => ended.push(r));
    const starting = w.voice.start();
    await tick();
    await w.voice.stop();
    await starting;
    // Before initDevices() finishes there is nothing to cancel: that disconnect was a no-op.
    expect(w.client().ignoredDisconnects).toBe(1);
    expect(w.voice.state).toBe('ended');
    prompt.resolve(); // the user clicks Allow after hanging up
    await tick();
    await tick();
    // The mic that opens is released at once, and nothing else happens: the
    // prompt comes before the mint, so no ticket is spent and nothing connects.
    expect(w.client().micOpen).toBe(false);
    expect(w.client().micStops).toBe(1);
    expect(w.client().connectParams).toBeUndefined();
    expect(w.deps.request).not.toHaveBeenCalled();
    expect(w.voice.state).toBe('ended');
    expect(w.states).toEqual(['connecting', 'ended']);
    expect(ended).toEqual(['stopped']);
  });

  it('a prompt answered after the hang-up never connects, even with no onConnected', async () => {
    const w = world();
    const prompt = deferred<void>();
    FakePipecatClient.deviceGate = prompt.promise;
    const starting = w.voice.start();
    await tick();
    await w.voice.stop();
    await starting;
    w.client().opts.callbacks.onConnected = () => {};
    prompt.resolve();
    await tick();
    await tick();
    expect(w.client().live).toBe(false);
    expect(w.client().micOpen).toBe(false);
    expect(w.client().connectParams).toBeUndefined();
  });

  it('a prompt answered after the hang-up opens no call, even when bot-ready would never come', async () => {
    const w = world();
    const prompt = deferred<void>();
    const botReady = deferred<void>();
    FakePipecatClient.deviceGate = prompt.promise;
    FakePipecatClient.botReadyGate = botReady.promise; // the bot never says it is ready
    const starting = w.voice.start();
    await tick();
    await w.voice.stop();
    await starting;
    prompt.resolve();
    await tick();
    // Nothing connects at all (no bot-ready wait), and the mic is released.
    expect(w.client().live).toBe(false);
    expect(w.client().micOpen).toBe(false);
    expect(w.client().connectParams).toBeUndefined();
  });

  it('a stop during the microphone prompt then a new call: only the new call is left connected', async () => {
    const w = world();
    const prompt = deferred<void>();
    FakePipecatClient.deviceGate = prompt.promise;
    const first = w.voice.start();
    await tick();
    await w.voice.stop();
    await first;
    const second = w.voice.start();
    await tick();
    expect(FakePipecatClient.instances).toHaveLength(2);
    prompt.resolve(); // both prompts answered: both connects complete
    await second;
    await tick();
    const [abandoned, current] = FakePipecatClient.instances;
    expect(abandoned!.live).toBe(false);
    expect(current!.live).toBe(true);
    expect(w.voice.state).toBe('listening');
  });

  it('a late failure of the abandoned connect reports nothing', async () => {
    const w = world();
    const gate = deferred<void>();
    FakePipecatClient.connectGate = gate.promise;
    const errors: unknown[] = [];
    w.voice.on('error', (e) => errors.push(e));
    const starting = w.voice.start();
    await tick();
    await w.voice.stop();
    await starting;
    FakePipecatClient.failConnectWith = new Error('aborted');
    gate.resolve();
    await tick();
    expect(errors).toEqual([]);
    expect(w.voice.state).toBe('ended');
  });
});

describe('voice-service refusals', () => {
  function refusal(status: number, body?: unknown): Error {
    const cause =
      body === undefined
        ? { bodyUsed: false, json: async () => { throw new SyntaxError('not json'); } }
        : { bodyUsed: false, json: async () => body };
    return Object.assign(new Error(`WebRTC offer rejected with status ${status}`), { status, cause });
  }

  async function startWith(err: Error) {
    const w = world();
    const errors: Array<{ type: string; message: string }> = [];
    w.voice.on('error', (e) => errors.push(e));
    FakePipecatClient.failConnectWith = err;
    const rejection = await w.voice.start().catch((e: unknown) => e);
    return { w, errors, rejection: rejection as { type?: string } };
  }

  it("uses the service's error body when it is readable", async () => {
    const { errors, rejection } = await startWith(
      refusal(503, { error: { type: 'voice_at_capacity', message: 'All lines are busy' } }),
    );
    expect(errors).toEqual([{ type: 'voice_at_capacity', message: 'All lines are busy' }]);
    expect(rejection.type).toBe('voice_at_capacity');
  });

  it.each([
    [503, 'voice_at_capacity'],
    [401, 'voice_ticket_invalid'],
    [502, 'upstream_error'],
    [500, 'voice_error'],
  ])('maps status %i to %s when the body is unreadable', async (status, type) => {
    const { w, errors, rejection } = await startWith(refusal(status));
    expect(errors).toHaveLength(1);
    expect(errors[0]!.type).toBe(type);
    expect(rejection.type).toBe(type);
    expect(w.voice.state).toBe('error');
  });
});

describe('RTVI relay failures', () => {
  it('a throwing permission check still answers the tool call, as an error', async () => {
    const w = world();
    (w.deps.tools.checkPermission as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('secret detail'));
    await w.voice.start();
    await w.client().server({ type: 't2v-tool-call', tool_call_id: 'c1', tool_name: 'paint', arguments: {} });
    await tick();
    expect(w.client().sent).toHaveLength(1);
    const sent = w.client().sent[0]!;
    expect(sent.type).toBe('t2v-tool-result');
    const data = sent.data as { tool_call_id: string; result: string; is_error: boolean };
    expect(data.tool_call_id).toBe('c1');
    expect(data.is_error).toBe(true);
    expect(data.result).not.toContain('secret detail');
  });

  it('a throwing token refresh ends the call as auth_expired', async () => {
    const w = world();
    await w.voice.start();
    (w.deps.getValidAccessToken as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('network down'));
    const errors: Array<{ type: string; message: string }> = [];
    const ended: unknown[] = [];
    w.voice.on('error', (e) => errors.push(e));
    w.voice.on('ended', (r) => ended.push(r));
    await w.client().server({ type: 't2v-token-request' });
    await tick();
    expect(errors.map((e) => e.type)).toEqual(['auth_expired']);
    expect(errors[0]!.message).not.toContain('network down');
    expect(ended).toEqual(['auth_expired']);
    expect(w.voice.state).toBe('ended');
    expect(w.client().disconnected).toBe(1);
  });
});

describe('RTVI relay', () => {
  const CALL = { type: 't2v-tool-call', tool_call_id: 'c1', tool_name: 'set_background_color', arguments: { color: 'blue' } };
  type ToolResult = { tool_call_id: string; result: string; is_error: boolean };
  const resultAt = (w: ReturnType<typeof world>, i: number) => w.client().sent[i]!.data as ToolResult;

  it('allow: runs the registered handler and sends the string result', async () => {
    const w = world();
    const calls: unknown[] = [];
    w.voice.on('toolCall', (c) => calls.push(c));
    await w.voice.start();
    await w.client().server(CALL);
    expect(w.deps.tools.checkPermission).toHaveBeenCalledWith('set_background_color', { color: 'blue' });
    expect(w.executed).toEqual([{ name: 'set_background_color', args: { color: 'blue' } }]);
    expect(w.client().sent).toEqual([
      { type: 't2v-tool-result', data: { tool_call_id: 'c1', result: '{"ok":true}', is_error: false } },
    ]);
    expect(calls).toEqual([{ toolCallId: 'c1', toolName: 'set_background_color', arguments: { color: 'blue' } }]);
  });

  it('allow with updatedInput runs the corrected arguments', async () => {
    const w = world();
    w.permission.result = { action: 'allow', updatedInput: { color: 'navy' } };
    await w.voice.start();
    await w.client().server(CALL);
    expect(w.executed[0]!.args).toEqual({ color: 'navy' });
  });

  it('a tool call without arguments runs with {}', async () => {
    const w = world();
    await w.voice.start();
    await w.client().server({ type: 't2v-tool-call', tool_call_id: 'c1', tool_name: 'reset' });
    expect(w.executed).toEqual([{ name: 'reset', args: {} }]);
  });

  it('deny: sends an error result and never runs the handler', async () => {
    const w = world();
    w.permission.result = { action: 'deny', message: 'Not on this page' };
    await w.voice.start();
    await w.client().server(CALL);
    expect(w.executed).toEqual([]);
    expect(resultAt(w, 0)).toEqual({ tool_call_id: 'c1', result: '{"error":"Not on this page"}', is_error: true });
  });

  it('a tool error result is relayed as is_error', async () => {
    const w = world();
    (w.deps.tools.executeToolCall as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      result: '{"error":"Unknown tool: set_background_color"}',
      isError: true,
    });
    await w.voice.start();
    await w.client().server(CALL);
    expect(resultAt(w, 0)).toEqual({
      tool_call_id: 'c1',
      result: '{"error":"Unknown tool: set_background_color"}',
      is_error: true,
    });
  });

  it('a throwing toolCall listener is isolated: the call still runs and is answered', async () => {
    const w = world();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      w.voice.on('toolCall', () => {
        throw new Error('partner bug');
      });
      await w.voice.start();
      await w.client().server(CALL);
      await tick();
      expect(w.client().sent).toEqual([
        { type: 't2v-tool-result', data: { tool_call_id: 'c1', result: '{"ok":true}', is_error: false } },
      ]);
      expect(w.executed).toHaveLength(1);
      // Logged generically: the event name only, never the payload or the error.
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]).toEqual(['[Talk2View] a voice "toolCall" listener threw']);
    } finally {
      log.mockRestore();
    }
  });

  it('require_approval: raises a pending approval; Allow once runs it', async () => {
    const w = world();
    w.permission.result = { action: 'require_approval' };
    const approvals: unknown[] = [];
    w.voice.on('approvalChange', (a) => approvals.push(a));
    await w.voice.start();
    const relay = w.client().server(CALL);
    await tick();
    const pending = approvals[0] as {
      toolCallId: string;
      toolName: string;
      arguments: unknown;
      description: string;
      decide: (d: unknown) => void;
    };
    expect(pending.toolCallId).toBe('c1');
    expect(pending.toolName).toBe('set_background_color');
    expect(pending.arguments).toEqual({ color: 'blue' });
    expect(pending.description).toBe('Changes the page background');
    expect(w.client().sent).toEqual([]);
    pending.decide({ action: 'once' });
    await relay;
    await tick();
    expect(approvals[1]).toBeNull();
    expect(w.executed).toHaveLength(1);
    expect(resultAt(w, 0)).toMatchObject({ is_error: false });
  });

  it('require_approval: Allow once with edited input runs the edit', async () => {
    const w = world();
    w.permission.result = { action: 'require_approval' };
    let pending: any;
    w.voice.on('approvalChange', (a) => { if (a) pending = a; });
    await w.voice.start();
    const relay = w.client().server(CALL);
    await tick();
    pending.decide({ action: 'once', updatedInput: { color: 'teal' } });
    await relay;
    await tick();
    expect(w.executed).toEqual([{ name: 'set_background_color', args: { color: 'teal' } }]);
  });

  it('require_approval: Deny sends the feedback as the error', async () => {
    const w = world();
    w.permission.result = { action: 'require_approval' };
    let pending: any;
    w.voice.on('approvalChange', (a) => { if (a) pending = a; });
    await w.voice.start();
    const relay = w.client().server(CALL);
    await tick();
    pending.decide({ action: 'deny', feedback: 'wrong colour' });
    await relay;
    await tick();
    expect(w.executed).toEqual([]);
    expect(resultAt(w, 0).is_error).toBe(true);
    expect(JSON.parse(resultAt(w, 0).result)).toEqual({ error: 'The user declined: wrong colour' });
  });

  it('Always: the next call of the same tool skips the card', async () => {
    const w = world();
    w.permission.result = { action: 'require_approval' };
    let pending: any;
    w.voice.on('approvalChange', (a) => { if (a) pending = a; });
    await w.voice.start();
    const first = w.client().server(CALL);
    await tick();
    pending.decide({ action: 'always' });
    await first;
    await tick();
    pending = null;
    await w.client().server({ ...CALL, tool_call_id: 'c2' });
    expect(pending).toBeNull();
    expect(w.executed).toHaveLength(2);
    expect(w.client().sent.map((m) => (m.data as ToolResult).tool_call_id)).toEqual(['c1', 'c2']);
  });

  it('test_approval_timeout_denies_once', async () => {
    const w = world({ approvalTimeoutMs: 10 });
    w.permission.result = { action: 'require_approval' };
    let pending: any;
    const approvals: unknown[] = [];
    w.voice.on('approvalChange', (a) => {
      approvals.push(a);
      if (a) pending = a;
    });
    await w.voice.start();
    await w.client().server(CALL);
    await new Promise((r) => setTimeout(r, 30));
    expect(w.client().sent).toHaveLength(1);
    expect(resultAt(w, 0).is_error).toBe(true);
    expect(JSON.parse(resultAt(w, 0).result)).toEqual({ error: 'The user did not answer in time' });
    expect(approvals.at(-1)).toBeNull();
    pending.decide({ action: 'once' }); // late click: ignored
    await tick();
    expect(w.client().sent).toHaveLength(1);
    expect(w.executed).toEqual([]);
    expect(approvals.filter((a) => a === null)).toHaveLength(1);
  });

  it('auto-denies after 25 s by default, under the service’s 30 s tool timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const w = world({ approvalTimeoutMs: undefined });
      w.permission.result = { action: 'require_approval' };
      await w.voice.start();
      w.client().callbacks.onServerMessage?.(CALL);
      await vi.advanceTimersByTimeAsync(24_999);
      expect(w.client().sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(w.client().sent).toHaveLength(1);
      expect(JSON.parse(resultAt(w, 0).result)).toEqual({ error: 'The user did not answer in time' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a listener that throws when the card closes does not strand the call', async () => {
    const w = world();
    w.permission.result = { action: 'require_approval' };
    let pending: any;
    w.voice.on('approvalChange', (a) => {
      if (a) pending = a;
      else throw new Error('partner bug');
    });
    await w.voice.start();
    const relay = w.client().server(CALL);
    await tick();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      pending.decide({ action: 'once' });
    } finally {
      log.mockRestore();
    }
    await relay;
    await tick();
    expect(w.executed).toHaveLength(1);
    expect(resultAt(w, 0)).toMatchObject({ tool_call_id: 'c1', is_error: false });
  });

  it('a second approval supersedes the first', async () => {
    const w = world();
    w.permission.result = { action: 'require_approval' };
    const approvals: Array<{ toolCallId: string } | null> = [];
    w.voice.on('approvalChange', (a) => approvals.push(a));
    await w.voice.start();
    const a = w.client().server(CALL);
    await tick();
    const b = w.client().server({ ...CALL, tool_call_id: 'c2' });
    await a;
    await tick();
    expect(resultAt(w, 0)).toMatchObject({ tool_call_id: 'c1', is_error: true });
    expect(JSON.parse(resultAt(w, 0).result)).toEqual({ error: 'Superseded by a newer request' });
    expect(approvals.map((x) => x?.toolCallId ?? null)).toEqual(['c1', null, 'c2']);
    await w.voice.stop(); // denies c2 with "The call ended"
    await b;
    await tick();
    // The channel is gone: nothing is sent for c2 and nothing ran.
    expect(w.client().sent).toHaveLength(1);
    expect(w.executed).toEqual([]);
    expect(approvals.at(-1)).toBeNull();
  });

  it('Deny without feedback says the user declined', async () => {
    const w = world();
    w.permission.result = { action: 'require_approval' };
    let pending: any;
    w.voice.on('approvalChange', (a) => { if (a) pending = a; });
    await w.voice.start();
    const relay = w.client().server(CALL);
    await tick();
    pending.decide({ action: 'deny' });
    await relay;
    await tick();
    expect(JSON.parse(resultAt(w, 0).result)).toEqual({ error: 'The user declined' });
  });

  it('a result for an ended call is never sent', async () => {
    const w = world();
    const gate = deferred<{ result: string; isError: boolean }>();
    (w.deps.tools.executeToolCall as ReturnType<typeof vi.fn>).mockReturnValueOnce(gate.promise);
    await w.voice.start();
    await w.client().server(CALL);
    await w.voice.stop();
    gate.resolve({ result: '{"ok":true}', isError: false });
    await tick();
    expect(w.client().sent).toEqual([]);
  });

  it('answers a token request with a force-refreshed token', async () => {
    const w = world({ getValidAccessToken: vi.fn(async (o?: { forceRefresh?: boolean }) => (o?.forceRefresh ? 'jwt-2' : 'jwt-1')) });
    await w.voice.start();
    await w.client().server({ type: 't2v-token-request' });
    expect(w.deps.getValidAccessToken).toHaveBeenLastCalledWith({ forceRefresh: true });
    expect(w.client().sent).toEqual([{ type: 't2v-token', data: { access_token: 'jwt-2' } }]);
  });

  it('answers every token request in a turn, and never logs the token', async () => {
    let n = 1;
    const w = world({ getValidAccessToken: vi.fn(async () => `jwt-${++n}`) });
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    try {
      await w.voice.start();
      await w.client().server({ type: 't2v-token-request' });
      await w.client().server({ type: 't2v-token-request' });
      expect(w.client().sent).toEqual([
        { type: 't2v-token', data: { access_token: 'jwt-3' } },
        { type: 't2v-token', data: { access_token: 'jwt-4' } },
      ]);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('a dead session answers the token request with an empty token', async () => {
    const w = world({ getValidAccessToken: vi.fn(async (o?: { forceRefresh?: boolean }) => (o?.forceRefresh ? null : 'jwt-1')) });
    await w.voice.start();
    await w.client().server({ type: 't2v-token-request' });
    expect(w.client().sent).toEqual([{ type: 't2v-token', data: { access_token: '' } }]);
  });

  it('relays agent state and ignores unknown messages', async () => {
    const w = world();
    const states: unknown[] = [];
    w.voice.on('agentState', (s) => states.push(s));
    await w.voice.start();
    await w.client().server({ type: 't2v-agent-state', state: 'working' });
    await w.client().server({ type: 't2v-agent-state', state: 'idle' });
    await w.client().server({ type: 'something-else' });
    await w.client().server(null);
    expect(states).toEqual(['working', 'idle']);
    expect(w.client().sent).toEqual([]);
    expect(w.voice.state).toBe('listening');
  });
});

describe('teardown before events (stop always releases the mic)', () => {
  const CALL = { type: 't2v-tool-call', tool_call_id: 'c1', tool_name: 'paint', arguments: {} };

  function quietConsole() {
    return vi.spyOn(console, 'error').mockImplementation(() => {});
  }

  it('stop() with an open card disconnects although approvalChange(null) throws', async () => {
    const log = quietConsole();
    try {
      const w = world();
      w.permission.result = { action: 'require_approval' };
      const ended: unknown[] = [];
      w.voice.on('ended', (r) => ended.push(r));
      w.voice.on('approvalChange', (a) => {
        if (a === null) throw new Error('partner bug');
      });
      await w.voice.start();
      const relay = w.client().server(CALL);
      await tick();
      await w.voice.stop();
      await relay;
      expect(w.client().disconnected).toBe(1);
      expect(w.voice.state).toBe('ended');
      expect(ended).toEqual(['stopped']);
      expect(w.client().sent).toEqual([]);
      expect(w.executed).toEqual([]);
      expect(log).toHaveBeenCalledWith('[Talk2View] a voice "approvalChange" listener threw');
    } finally {
      log.mockRestore();
    }
  });

  it('a listener throwing on stateChange does not prevent the disconnect', async () => {
    const log = quietConsole();
    try {
      const w = world();
      const ended: unknown[] = [];
      w.voice.on('ended', (r) => ended.push(r));
      await w.voice.start();
      w.voice.on('stateChange', () => {
        throw new Error('partner bug');
      });
      await w.voice.stop();
      expect(w.client().disconnected).toBe(1);
      expect(w.voice.state).toBe('ended');
      expect(ended).toEqual(['stopped']);
    } finally {
      log.mockRestore();
    }
  });

  it('disconnects before any listener hears of the ending', async () => {
    const w = world();
    w.permission.result = { action: 'require_approval' };
    const seen: Array<[string, number]> = [];
    const at = (name: string) => () => seen.push([name, w.client().disconnected]);
    await w.voice.start();
    const relay = w.client().server(CALL);
    await tick();
    w.voice.on('approvalChange', at('approvalChange'));
    w.voice.on('error', at('error'));
    w.voice.on('stateChange', at('stateChange'));
    w.voice.on('ended', at('ended'));
    await w.client().server({ type: 't2v-call-ended', reason: 'budget_exhausted' });
    await relay;
    expect(seen).toEqual([
      ['approvalChange', 1],
      ['error', 1],
      ['stateChange', 1],
      ['ended', 1],
    ]);
  });
});

describe('hang-up races', () => {
  const CALL = { type: 't2v-tool-call', tool_call_id: 'c1', tool_name: 'paint', arguments: {} };

  /** Make the fake client's disconnect() wait on a gate (a slow hang-up). */
  function slowDisconnect(w: ReturnType<typeof world>) {
    const gate = deferred<void>();
    const c = w.client();
    const real = c.disconnect.bind(c);
    c.disconnect = async () => {
      await gate.promise;
      await real();
    };
    return gate;
  }

  it.each(['require_approval', 'allow'] as const)(
    'stop during a pending permission check (%s): no card, no tool run, nothing sent',
    async (action) => {
      const w = world();
      const perm = deferred<PermissionCheckResult>();
      (w.deps.tools.checkPermission as ReturnType<typeof vi.fn>).mockReturnValueOnce(perm.promise);
      const approvals: unknown[] = [];
      w.voice.on('approvalChange', (a) => approvals.push(a));
      await w.voice.start();
      await w.client().server(CALL);
      await w.voice.stop();
      perm.resolve({ action });
      await tick();
      expect(approvals).toEqual([]);
      expect(w.executed).toEqual([]);
      expect(w.client().sent).toEqual([]);
      expect(w.voice.state).toBe('ended');
    },
  );

  it('a late Allow after stop never runs the tool', async () => {
    const w = world();
    w.permission.result = { action: 'require_approval' };
    let pending: any;
    w.voice.on('approvalChange', (a) => { if (a) pending = a; });
    await w.voice.start();
    await w.client().server(CALL);
    await w.voice.stop();
    pending.decide({ action: 'once' });
    await tick();
    expect(w.executed).toEqual([]);
    expect(w.client().sent).toEqual([]);
  });

  it('an Allow clicked while the hang-up is still disconnecting never runs the tool', async () => {
    const w = world();
    w.permission.result = { action: 'require_approval' };
    let pending: any;
    w.voice.on('approvalChange', (a) => { if (a) pending = a; });
    await w.voice.start();
    await w.client().server(CALL);
    const gate = slowDisconnect(w);
    const stopping = w.voice.stop();
    pending.decide({ action: 'always' }); // the card is still up mid-disconnect
    await tick();
    gate.resolve();
    await stopping;
    await tick();
    expect(w.executed).toEqual([]);
    expect(w.client().sent).toEqual([]);
  });

  it('concurrent stop() calls give one disconnect and one ended', async () => {
    const w = world();
    const ended: unknown[] = [];
    w.voice.on('ended', (r) => ended.push(r));
    await w.voice.start();
    const gate = slowDisconnect(w);
    const both = Promise.all([w.voice.stop(), w.voice.stop()]);
    await tick();
    gate.resolve();
    await both;
    expect(ended).toEqual(['stopped']);
    expect(w.client().disconnected).toBe(1);
    expect(w.states).toEqual(['connecting', 'listening', 'ended']);
  });

  it('a server-side end during a stop joins it: one ended', async () => {
    const w = world();
    const ended: unknown[] = [];
    w.voice.on('ended', (r) => ended.push(r));
    await w.voice.start();
    const gate = slowDisconnect(w);
    const stopping = w.voice.stop();
    w.client().callbacks.onServerMessage?.({ type: 't2v-call-ended', reason: 'idle' });
    gate.resolve();
    await stopping;
    await tick();
    expect(ended).toEqual(['stopped']);
    expect(w.client().disconnected).toBe(1);
  });
});

describe('final review fixes', () => {
  it('a start() then stop() inside an ended listener end the new call (I1)', async () => {
    const w = world();
    const ended: unknown[] = [];
    let restarted: Promise<void> | null = null;
    w.voice.on('ended', (r) => {
      ended.push(r);
      if (restarted) return;
      restarted = w.voice.start();
      void w.voice.stop();
    });
    await w.voice.start();
    await w.voice.stop();
    await restarted;
    await tick();
    expect(w.voice.state).toBe('ended');
    expect(FakePipecatClient.instances.filter((c) => c.live)).toEqual([]);
    expect(ended).toEqual(['stopped', 'stopped']);
  });

  it('concurrent stop() calls still join one ending after the fix (I1)', async () => {
    const w = world();
    const ended: unknown[] = [];
    w.voice.on('ended', (r) => ended.push(r));
    // A stop() from an error listener during the ending joins it.
    w.voice.on('error', () => void w.voice.stop());
    await w.voice.start();
    await w.client().server({ type: 't2v-call-ended', reason: 'budget_exhausted' });
    await tick();
    expect(ended).toEqual(['budget_exhausted']);
    expect(w.client().disconnected).toBe(1);
  });

  it('expire() ends a live call as auth_expired, with an auth_expired error (I2)', async () => {
    const w = world();
    const errors: Array<{ type: string }> = [];
    const ended: unknown[] = [];
    w.voice.on('error', (e) => errors.push(e));
    w.voice.on('ended', (r) => ended.push(r));
    await w.voice.start();
    await w.voice.expire();
    expect(errors.map((e) => e.type)).toEqual(['auth_expired']);
    expect(ended).toEqual(['auth_expired']);
    expect(w.client().live).toBe(false);
    expect(w.voice.state).toBe('ended');
  });

  it('expire() mid-start ends the start as auth_expired, and never connects (I2)', async () => {
    const mint = deferred<typeof MINT>();
    const w = world({ request: vi.fn(() => mint.promise) as unknown as T2VVoiceDeps['request'] });
    const errors: Array<{ type: string }> = [];
    const ended: unknown[] = [];
    w.voice.on('error', (e) => errors.push(e));
    w.voice.on('ended', (r) => ended.push(r));
    const starting = w.voice.start();
    await tick();
    await w.voice.expire();
    mint.resolve(MINT);
    await starting;
    // Built before the mint (the mic opens first) but never connected, and its mic is released.
    expect(FakePipecatClient.instances.every((c) => c.connectParams === undefined && !c.micOpen)).toBe(true);
    expect(errors.map((e) => e.type)).toEqual(['auth_expired']);
    expect(ended).toEqual(['auth_expired']);
  });

  it('expire() when idle or ended does nothing (I2)', async () => {
    const w = world();
    const ended: unknown[] = [];
    w.voice.on('ended', (r) => ended.push(r));
    await w.voice.expire();
    await w.voice.start();
    await w.voice.stop();
    await w.voice.expire();
    expect(ended).toEqual(['stopped']);
  });

  it('a denied microphone reports mic_unavailable and ends the call (I3)', async () => {
    const w = world();
    const errors: Array<{ type: string; message: string }> = [];
    const ended: unknown[] = [];
    w.voice.on('error', (e) => errors.push(e));
    w.voice.on('ended', (r) => ended.push(r));
    await w.voice.start();
    w.client().callbacks.onDeviceError?.(
      Object.assign(new Error('NotAllowedError: Permission denied'), { devices: ['mic'], type: 'permissions' }),
    );
    await tick();
    expect(errors).toEqual([{ type: 'mic_unavailable', message: expect.stringMatching(/microphone/i) }]);
    expect(errors[0]!.message).not.toContain('NotAllowedError');
    expect(ended).toEqual(['error']);
    expect(w.voice.state).toBe('ended');
    expect(w.client().live).toBe(false);
  });

  it('a mic denied at the prompt ends the call, which is closed once connect() completes (I3 + C1)', async () => {
    const w = world();
    const prompt = deferred<void>();
    FakePipecatClient.deviceGate = prompt.promise;
    const errors: Array<{ type: string }> = [];
    w.voice.on('error', (e) => errors.push(e));
    const starting = w.voice.start();
    await tick();
    w.client().callbacks.onDeviceError?.({ devices: ['mic'], type: 'permissions', message: 'denied' });
    await starting;
    expect(errors.map((e) => e.type)).toEqual(['mic_unavailable']);
    expect(w.voice.state).toBe('ended');
    prompt.resolve();
    await tick();
    await tick();
    expect(w.client().live).toBe(false);
  });

  it('a camera-only device error is ignored (I3)', async () => {
    const w = world();
    const errors: unknown[] = [];
    w.voice.on('error', (e) => errors.push(e));
    await w.voice.start();
    w.client().callbacks.onDeviceError?.({ devices: ['cam'], type: 'not-found', message: 'no camera' });
    await tick();
    expect(errors).toEqual([]);
    expect(w.voice.state).toBe('listening');
  });

  it('an unknown server end reason is reported as "error"', async () => {
    const w = world();
    const ended: unknown[] = [];
    w.voice.on('ended', (r) => ended.push(r));
    await w.voice.start();
    await w.client().server({ type: 't2v-call-ended', reason: 'made_up' });
    expect(ended).toEqual(['error']);
    const v = world();
    const ended2: unknown[] = [];
    v.voice.on('ended', (r) => ended2.push(r));
    await v.voice.start();
    await v.client().server({ type: 't2v-call-ended' });
    expect(ended2).toEqual(['error']);
  });

  it('a failed library load never mints a ticket', async () => {
    const w = world({ loadLibs: async () => { throw new Error('chunk failed'); } });
    await expect(w.voice.start()).rejects.toMatchObject({ type: 'voice_error' });
    expect(w.deps.request).not.toHaveBeenCalled();
    expect(w.voice.state).toBe('error');
  });

  it('the default audio sink keeps one hidden <audio>: a renegotiated track replaces the old one', async () => {
    vi.stubGlobal('MediaStream', class { constructor(public tracks: unknown[]) {} });
    try {
      const w = world({ attachAudio: undefined });
      await w.voice.start();
      const t1 = { kind: 'audio', id: 'a' } as MediaStreamTrack;
      const t2 = { kind: 'audio', id: 'b' } as MediaStreamTrack;
      w.client().callbacks.onTrackStarted?.(t1, { local: false });
      w.client().callbacks.onTrackStarted?.(t2, { local: false });
      const els = document.querySelectorAll('audio');
      expect(els).toHaveLength(1);
      expect((els[0]!.srcObject as unknown as { tracks: unknown[] }).tracks).toEqual([t2]);
      await w.voice.stop();
      expect(document.querySelectorAll('audio')).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('T2VVoice.start: faster start', () => {
  function gate<T = void>() {
    let open!: (v: T) => void;
    const promise = new Promise<T>((r) => (open = r));
    return { promise, open };
  }

  it('loads the call libraries while the session is still being checked', async () => {
    const session = gate<boolean>();
    const loadLibs = vi.fn(async () => ({ PipecatClient: FakePipecatClient as any, SmallWebRTCTransport: FakeTransport as any }));
    const w = world({ ensureSession: vi.fn(() => session.promise), loadLibs });
    const started = w.voice.start();
    await Promise.resolve();
    expect(loadLibs).toHaveBeenCalledOnce(); // before the session answered
    session.open(true);
    await started;
    expect(w.voice.state).toBe('listening');
  });

  it('fetches the access token alongside the mint, not after it', async () => {
    const mint = gate<typeof MINT>();
    const w = world({ request: vi.fn(() => mint.promise) as unknown as T2VVoiceDeps['request'] });
    const started = w.voice.start();
    await new Promise((r) => setTimeout(r, 0));
    expect(w.deps.getValidAccessToken).toHaveBeenCalledOnce(); // mint still pending
    mint.open(MINT);
    await started;
    expect(w.client().connectParams.webrtcRequestParams.requestData.access_token).toBe('jwt-1');
  });

  it('reports the mint failure, not a token failure racing it', async () => {
    const err = Object.assign(new Error('Voice is not enabled'), { type: 'voice_disabled' });
    const w = world({
      request: vi.fn(async () => {
        throw err;
      }) as unknown as T2VVoiceDeps['request'],
      getValidAccessToken: vi.fn(async () => {
        throw new Error('refresh failed');
      }),
    });
    await expect(w.voice.start()).rejects.toBe(err);
  });

  it('a preload is reused by start(), and a failed one is retried', async () => {
    let calls = 0;
    const loadLibs = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('chunk failed');
      return { PipecatClient: FakePipecatClient as any, SmallWebRTCTransport: FakeTransport as any };
    });
    const w = world({ loadLibs });
    w.voice.preload(); // fails
    await new Promise((r) => setTimeout(r, 0));
    w.voice.preload(); // retried, succeeds
    await new Promise((r) => setTimeout(r, 0));
    await w.voice.start(); // reuses it
    expect(loadLibs).toHaveBeenCalledTimes(2);
    expect(w.voice.state).toBe('listening');
  });

  it('logs where the start spent its time only when t2v:debug is on, without anything about the user', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      await world().voice.start();
      expect(debug).not.toHaveBeenCalled();
      localStorage.setItem('t2v:debug', '1');
      await world().voice.start();
      expect(debug).toHaveBeenCalledOnce();
      const [label, steps] = debug.mock.calls[0]!;
      expect(label).toBe('[Talk2View] voice start, ms since click');
      expect(Object.keys(steps as object)).toEqual(['session', 'libs', 'mic', 'mint', 'token', 'connected']);
      expect(JSON.stringify(steps)).not.toMatch(/jwt|pk_|ticket/);
    } finally {
      localStorage.removeItem('t2v:debug');
      debug.mockRestore();
    }
  });
});

describe('T2VVoice.start: the microphone and the ticket', () => {
  it('opens the mic before minting while the browser will still ask (a 60 s ticket must not expire on the prompt)', async () => {
    const prompt = deferred<void>();
    FakePipecatClient.deviceGate = null;
    const w = world({ micPermission: async () => 'prompt' });
    FakePipecatClient.deviceGate = prompt.promise;
    const starting = w.voice.start();
    await tick();
    expect(w.deps.request).not.toHaveBeenCalled(); // still waiting on the prompt: no ticket yet
    prompt.resolve();
    await starting;
    expect(w.deps.request).toHaveBeenCalledOnce();
    expect(w.voice.state).toBe('listening');
  });

  it('opens an already-allowed mic alongside the mint', async () => {
    const devices = deferred<void>();
    const w = world({ micPermission: async () => 'granted' });
    FakePipecatClient.deviceGate = devices.promise;
    const starting = w.voice.start();
    await tick();
    await tick();
    expect(w.deps.request).toHaveBeenCalledOnce(); // minting while the mic opens
    devices.resolve();
    await starting;
    expect(w.voice.state).toBe('listening');
    expect(w.client().connectParams.webrtcRequestParams.requestData.ticket).toBe(MINT.ticket);
  });

  it('a hang-up during the mint releases a mic that is already open', async () => {
    const mint = deferred<typeof MINT>();
    const w = world({
      micPermission: async () => 'granted',
      request: vi.fn(() => mint.promise) as unknown as T2VVoiceDeps['request'],
    });
    const starting = w.voice.start();
    await tick();
    await tick();
    expect(w.client().micOpen).toBe(true);
    await w.voice.stop();
    expect(w.client().micOpen).toBe(false); // released by the hang-up itself
    mint.resolve(MINT);
    await starting;
    expect(w.client().connectParams).toBeUndefined();
  });

  it.each(['the mint answers', 'the mint fails', 'the token arrives'] as const)(
    'an allowed mic still opening at a hang-up mid-start is released once it opens (%s after the hang-up)',
    async (after) => {
      const devices = deferred<void>();
      let answerMint!: (mint: typeof MINT) => void;
      let failMint!: (err: Error) => void;
      const mint = new Promise<typeof MINT>((resolve, reject) => {
        answerMint = resolve;
        failMint = reject;
      });
      const token = deferred<string | null>();
      const w = world({
        micPermission: async () => 'granted',
        request: vi.fn(() => (after === 'the token arrives' ? Promise.resolve(MINT) : mint)) as unknown as T2VVoiceDeps['request'],
        getValidAccessToken: vi.fn(() => (after === 'the token arrives' ? token.promise : Promise.resolve('jwt-1'))),
      });
      FakePipecatClient.deviceGate = devices.promise; // the mic opens alongside the mint, slowly
      const starting = w.voice.start();
      await tick();
      expect(w.deps.request).toHaveBeenCalledOnce();
      await w.voice.stop(); // the mic has not opened yet: the hang-up finds none to release
      if (after === 'the mint answers') answerMint(MINT);
      else if (after === 'the mint fails') failMint(new Error('the engine is down'));
      else token.resolve('jwt-1');
      await starting;
      devices.resolve(); // it opens after all
      await tick();
      expect(w.client().micOpen).toBe(false);
      expect(w.client().micStops).toBe(1);
      expect(w.client().connectParams).toBeUndefined();
    },
  );

  it('a refused mint releases an allowed mic still opening, once it opens', async () => {
    const devices = deferred<void>();
    const err = Object.assign(new Error('You have used up your credits for now.'), { type: 'insufficient_credit' });
    const w = world({
      micPermission: async () => 'granted',
      request: vi.fn(async () => {
        throw err;
      }) as unknown as T2VVoiceDeps['request'],
    });
    FakePipecatClient.deviceGate = devices.promise; // the refusal comes before the mic has opened
    await expect(w.voice.start()).rejects.toBe(err);
    expect(w.voice.state).toBe('error');
    devices.resolve();
    await tick();
    expect(w.client().micOpen).toBe(false);
    expect(w.client().micStops).toBe(1);
  });

  // In the browser every Pipecat client reads its microphone from Daily's one
  // call object per page, so a stop through the old client would stop the new
  // call's track. The fake keeps a track per client: that stop shows as the
  // old client's `micStops`.
  it('a late release leaves alone the mic a newer start has asked for since', async () => {
    const devices = deferred<void>();
    const mint = deferred<typeof MINT>();
    const request = vi.fn().mockReturnValueOnce(mint.promise).mockResolvedValue(MINT);
    const w = world({ micPermission: async () => 'granted', request: request as unknown as T2VVoiceDeps['request'] });
    FakePipecatClient.deviceGate = devices.promise; // the first start's mic opens slowly
    const first = w.voice.start();
    await tick();
    expect(request).toHaveBeenCalledOnce();
    await w.voice.stop(); // mid-mint: the mic has not opened, so the hang-up released none
    FakePipecatClient.deviceGate = null; // the second start's opens at once
    const second = w.voice.start(); // waits for the first mint, then asks for the mic
    mint.resolve(MINT);
    await first;
    await second;
    expect(w.voice.state).toBe('listening');
    devices.resolve(); // the first start's mic opens after the second has asked
    await tick();
    const [old, current] = FakePipecatClient.instances;
    expect(old!.micStops).toBe(0);
    expect(current!.micOpen).toBe(true);
    expect(current!.micStops).toBe(0);
  });

  it('a newer start that ends before it asks for the mic still lets the late release run', async () => {
    const devices = deferred<void>();
    const mint = deferred<typeof MINT>();
    const w = world({
      micPermission: async () => 'granted',
      request: vi.fn(() => mint.promise) as unknown as T2VVoiceDeps['request'],
      ensureSession: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
    });
    FakePipecatClient.deviceGate = devices.promise;
    const first = w.voice.start();
    await tick();
    await w.voice.stop();
    const second = w.voice.start(); // signed out meanwhile: it never asks for the mic
    mint.resolve(MINT);
    await first;
    await expect(second).rejects.toMatchObject({ type: 'account_required' });
    devices.resolve();
    await tick();
    expect(FakePipecatClient.instances).toHaveLength(1);
    expect(w.client().micOpen).toBe(false);
    expect(w.client().micStops).toBe(1);
  });

  it('a start that fails after the mic opened releases it', async () => {
    const w = world({ getValidAccessToken: vi.fn(async () => null) });
    await expect(w.voice.start()).rejects.toMatchObject({ type: 'auth_expired' });
    expect(w.client().micStops).toBe(1);
    expect(w.client().micOpen).toBe(false);
    expect(w.client().connectParams).toBeUndefined();
  });

  it('the ICE servers from the mint reach the transport before it connects', async () => {
    const w = world({ micPermission: async () => 'granted' });
    await w.voice.start();
    expect((w.client().opts.transport as FakeTransport).iceServers).toHaveLength(2);
  });

  it('ICE servers the mint garbles fail the start before it connects, as voice_error', async () => {
    const w = world({ request: vi.fn(async () => ({ ...MINT, ice_servers: [null] })) as unknown as T2VVoiceDeps['request'] });
    await expect(w.voice.start()).rejects.toMatchObject({ type: 'voice_error' });
    expect(w.client().connectParams).toBeUndefined();
  });
});

// ── ElevenLabs calls ──

/** Helper: an SSE chunk with text content, as `tests/core/sessions.test.ts` builds it. */
function textChunk(content: string): ChatCompletionChunk {
  return {
    id: 'test',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'test',
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
    thread_id: 'thread_1',
  };
}

/** Helper: a stop chunk. */
function stopChunk(): ChatCompletionChunk {
  return {
    id: 'test',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'test',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    thread_id: 'thread_1',
  };
}

/** Helper: a client tool call's interrupt. */
function interruptChunk(toolName: string, toolCallId: string, args: Record<string, unknown>): ChatCompletionChunk {
  return {
    id: 'test',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'test',
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    thread_id: 'thread_1',
    interrupt: { type: 'tool_call', tool_name: toolName, tool_call_id: toolCallId, arguments: args },
  };
}

/** Helper: the engine's error chunk, its message mirrored into the text as the engine sends it. */
function errorChunk(type: string, message: string): ChatCompletionChunk {
  return {
    id: 'test',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'test',
    choices: [{ index: 0, delta: { content: message }, finish_reason: 'stop' }],
    thread_id: 'thread_1',
    error: { type, message },
  };
}

/** A fake engine client: each stream request takes the next reply. */
function engineClient(...replies: ChatCompletionChunk[][]): T2VClient {
  return {
    streamRequest: vi.fn().mockImplementation(async function* () {
      for (const chunk of replies.shift() ?? []) yield chunk;
    }),
  } as unknown as T2VClient;
}

/** The end-user's chat session the mint names, over a fake engine. */
function chatSession(id: string, engine: T2VClient, tools: Partial<T2VTools> = {}): T2VSession {
  return new T2VSession({ session_id: id, thread_id: '', model: '' }, engine, {
    hasHandler: () => true,
    checkPermission: vi.fn(async () => ({ action: 'allow' })),
    getDescription: () => '',
    executeToolCall: vi.fn(async () => ({ result: '{"ok":true}', isError: false })),
    ...tools,
  } as unknown as T2VTools);
}

/** A request's JSON body. */
function bodyOf(init?: RequestInit): Record<string, any> {
  return JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
}

/** The ElevenLabs library's conversation, as the controller's call drives it. */
class FakeElevenLabsConversation {
  sent: string[] = [];
  ended = 0;
  constructor(
    public opts: Record<string, any>,
    private readonly id: string,
  ) {}
  getId(): string {
    return this.id;
  }
  sendUserMessage(text: string): void {
    this.sent.push(text);
  }
  async endSession(): Promise<void> {
    this.ended += 1;
    this.opts.onDisconnect?.({ reason: 'user' });
  }
}

/**
 * A fake `@elevenlabs/client`. `startSession` waits on `control.gate`,
 * rejects with `control.failWith`, or connects to `control.id`, firing
 * `onConnect` before it resolves, as the library does. It notes whether a
 * Pipecat microphone was still open as it started.
 */
function fakeElevenLabs() {
  const control = {
    failWith: null as Error | null,
    gate: null as Promise<void> | null,
    id: EL.conversation_id,
    micOpenAtStart: [] as boolean[],
  };
  const conversations: FakeElevenLabsConversation[] = [];
  const startSession = vi.fn(async (opts: Record<string, any>) => {
    control.micOpenAtStart.push(FakePipecatClient.instances.some((c) => c.micOpen));
    if (control.gate) await control.gate;
    if (control.failWith) throw control.failWith;
    const conversation = new FakeElevenLabsConversation(opts, control.id);
    conversations.push(conversation);
    opts.onConnect?.({ conversationId: control.id });
    return conversation;
  });
  const libs: ElevenLabsLibs = { startSession };
  return { libs, startSession, control, conversations, conversation: () => conversations.at(-1)! };
}

/** Every ElevenLabs world a test built: each is hung up after the test. */
const elWorlds: Array<{ voice: T2VVoice }> = [];

/**
 * A world whose engine picks ElevenLabs while the mint allows it, and Gemini
 * Live once ElevenLabs is left out. `engine.voiceModel` is the hosted mint's
 * voice model (default `elevenlabs`); `engine.elevenlabs` changes its
 * ElevenLabs half. An end report answers `engine.endReport()`, or `{}`.
 */
function elWorld(
  overrides: Partial<T2VVoiceDeps> = {},
  engine: { voiceModel?: VoiceModelId; elevenlabs?: Partial<ElevenLabsCallInfo>; endReport?: () => Promise<unknown> } = {},
) {
  const el = fakeElevenLabs();
  const mintEl = { ...MINT_EL, voice_model: engine.voiceModel ?? 'elevenlabs', elevenlabs: { ...EL, ...engine.elevenlabs } };
  const request = vi.fn(async (endpoint: string, init?: RequestInit): Promise<unknown> => {
    if (endpoint !== '/v1/voice/sessions') return engine.endReport ? engine.endReport() : {};
    return bodyOf(init).voice_models?.includes('elevenlabs') ? mintEl : MINT;
  });
  const loadElevenLabs = vi.fn(async () => el.libs);
  const w = world({ request: request as unknown as T2VVoiceDeps['request'], loadElevenLabs, ...overrides });
  elWorlds.push(w);
  const notes: string[] = [];
  const started: unknown[] = [];
  const ended: unknown[] = [];
  const errors: Array<{ type: string; message: string }> = [];
  const agentStates: unknown[] = [];
  w.voice.on('note', (n) => notes.push(n));
  w.voice.on('callStarted', (c) => started.push(c));
  w.voice.on('ended', (r) => ended.push(r));
  w.voice.on('error', (e) => errors.push(e));
  w.voice.on('agentState', (s) => agentStates.push(s));
  /** The end reports sent, as `[endpoint, body]`. */
  const endReports = () =>
    request.mock.calls
      .filter(([endpoint]) => endpoint.startsWith('/v1/voice/calls/'))
      .map(([endpoint, init]) => [endpoint, bodyOf(init)]);
  return { ...w, el, request, loadElevenLabs, notes, started, ended, errors, agentStates, endReports };
}

describe('T2VVoice.start: an ElevenLabs call', () => {
  afterEach(async () => {
    for (const w of elWorlds.splice(0)) await w.voice.stop();
  });

  it('client library is loaded only on an elevenlabs call', async () => {
    const loadElevenLabs = vi.fn();
    const gemini = world({ loadElevenLabs });
    await gemini.voice.start();
    expect(loadElevenLabs).not.toHaveBeenCalled();
    await gemini.voice.stop();

    const w = elWorld();
    await w.voice.start();
    expect(w.loadElevenLabs).toHaveBeenCalledOnce();
    expect(w.el.startSession).toHaveBeenCalledOnce();
    expect(FakePipecatClient.instances.every((c) => c.connectParams === undefined)).toBe(true); // no Pipecat connect
  });

  it('an elevenlabs-medical-live mint runs on the ElevenLabs connection and reports its voice model', async () => {
    const w = elWorld({}, { voiceModel: 'elevenlabs-medical-live' });
    await w.voice.start();
    expect(w.loadElevenLabs).toHaveBeenCalledOnce();
    expect(w.el.startSession).toHaveBeenCalledOnce();
    expect(FakePipecatClient.instances.every((c) => c.connectParams === undefined)).toBe(true);
    expect(w.started).toEqual([{ voiceModel: 'elevenlabs-medical-live', greeting: EL.greeting }]);
    expect(w.voice.state).toBe('listening');
  });

  it('an elevenlabs mint still reports elevenlabs', async () => {
    const w = elWorld();
    await w.voice.start();
    expect(w.started).toEqual([{ voiceModel: 'elevenlabs', greeting: EL.greeting }]);
  });

  it('a medical live call that cannot connect falls back to Gemini Live, leaving out every ElevenLabs voice model', async () => {
    const w = elWorld({}, { voiceModel: 'elevenlabs-medical-live' });
    w.el.control.failWith = new Error('could not establish signal connection');
    await w.voice.start();
    expect(w.request.mock.calls.map((c) => [c[0], bodyOf(c[1])])).toEqual([
      ['/v1/voice/sessions', { voice_models: ['gemini-live', 'elevenlabs', 'elevenlabs-medical', 'elevenlabs-medical-live', 'gemini-live-duplex'] }],
      ['/v1/voice/calls/conv_1/end', { reason: 'connect_failed' }],
      ['/v1/voice/sessions', { voice_models: ['gemini-live', 'gemini-live-duplex'] }],
    ]);
    expect(w.notes).toEqual([couldNotConnectNote('gemini-live', 'elevenlabs-medical-live')]);
    expect(w.started).toEqual([{ voiceModel: 'gemini-live', greeting: null }]);
    expect(w.errors).toEqual([]);
  });

  it('an elevenlabs call that cannot connect still names ElevenLabs in its note', async () => {
    const w = elWorld();
    w.el.control.failWith = new Error('could not establish signal connection');
    await w.voice.start();
    expect(w.notes).toEqual([couldNotConnectNote('gemini-live', 'elevenlabs')]);
  });

  it('an elevenlabs mint releases the pipecat microphone before the call starts', async () => {
    const w = elWorld();
    await w.voice.start();
    expect(w.client().micOpen).toBe(false);
    expect(w.client().connectParams).toBeUndefined();
    expect(w.el.control.micOpenAtStart).toEqual([false]);
    expect(w.voice.state).toBe('listening');
    expect(w.states).toEqual(['connecting', 'listening']);
    expect(w.started).toEqual([{ voiceModel: 'elevenlabs', greeting: EL.greeting }]);
  });

  it('an allowed microphone still opening at the mint is released before the call starts', async () => {
    const devices = deferred<void>();
    const w = elWorld({ micPermission: async () => 'granted' });
    FakePipecatClient.deviceGate = devices.promise;
    const starting = w.voice.start();
    await tick();
    await tick();
    expect(w.request).toHaveBeenCalledOnce(); // minted while the mic opens
    expect(w.el.startSession).not.toHaveBeenCalled();
    devices.resolve();
    await starting;
    expect(w.el.control.micOpenAtStart).toEqual([false]);
    expect(w.client().micOpen).toBe(false);
    expect(w.voice.state).toBe('listening');
  });

  it('relays the transcript; a library error is a transport_error, its text only in the debug log', async () => {
    const w = elWorld();
    const transcripts: unknown[] = [];
    w.voice.on('transcript', (t) => transcripts.push(t));
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      await w.voice.start();
      const { opts } = w.el.conversation();
      opts.onMessage({ message: 'hello', role: 'user' });
      opts.onMessage({ message: 'Hi there.', role: 'agent' });
      opts.onError('Server error: Internal error');
      expect(transcripts).toEqual([
        { role: 'user', text: 'hello', final: true },
        { role: 'bot', text: 'Hi there.', final: true },
      ]);
      // The fixed message a Gemini Live transport error falls back to: the button shows its own copy.
      expect(w.errors).toEqual([{ type: 'transport_error', message: 'Voice connection error' }]);
      expect(debug).not.toHaveBeenCalled();
      localStorage.setItem('t2v:debug', '1');
      opts.onError('Client tool execution failed with following error: boom');
      expect(w.errors.map((e) => e.message)).toEqual(['Voice connection error', 'Voice connection error']);
      expect(debug).toHaveBeenCalledOnce();
      expect(debug.mock.calls[0]).toContain('Client tool execution failed with following error: boom');
    } finally {
      localStorage.removeItem('t2v:debug');
      debug.mockRestore();
    }
  });

  it("strips tone cues from the agent's lines on both voice models, drops a cue-only line, and leaves the user's words alone", async () => {
    // Gemini Live: the Pipecat client's callbacks.
    const gemini = world();
    const geminiLines: unknown[] = [];
    gemini.voice.on('transcript', (t) => geminiLines.push(t));
    await gemini.voice.start();
    const { onBotTranscript, onUserTranscript } = gemini.client().callbacks;
    onBotTranscript!({ text: '[sad] Sorry about that.' });
    onBotTranscript!({ text: '[sighs]' }); // only a cue: nothing is said, so nothing is emitted
    onUserTranscript!({ text: '[sad] me', final: true });
    onBotTranscript!({ text: 'Plain words.' });
    expect(geminiLines).toEqual([
      { role: 'bot', text: 'Sorry about that.', final: true },
      { role: 'user', text: '[sad] me', final: true },
      { role: 'bot', text: 'Plain words.', final: true },
    ]);
    await gemini.voice.stop();

    // ElevenLabs: the library's onMessage, through the call.
    const w = elWorld();
    const lines: unknown[] = [];
    w.voice.on('transcript', (t) => lines.push(t));
    await w.voice.start();
    const { opts } = w.el.conversation();
    opts.onMessage({ message: '[excited] Done!', role: 'agent' });
    opts.onMessage({ message: '[laughs softly]', role: 'agent' });
    opts.onMessage({ message: '[excited] me too', role: 'user' });
    opts.onMessage({ message: 'See [Figure 2]', role: 'agent' });
    expect(lines).toEqual([
      { role: 'bot', text: 'Done!', final: true },
      { role: 'user', text: '[excited] me too', final: true },
      { role: 'bot', text: 'See [Figure 2]', final: true },
    ]);
  });

  it("hides non-speech markers on both sides of a call, and drops a line that was only a marker", async () => {
    const gemini = world();
    const lines: unknown[] = [];
    gemini.voice.on('transcript', (t) => lines.push(t));
    await gemini.voice.start();
    const { onBotTranscript, onUserTranscript } = gemini.client().callbacks;
    onUserTranscript!({ text: '<noise>', final: true });
    onUserTranscript!({ text: '<noise> open the', final: false });
    onUserTranscript!({ text: 'open the {pause} first study', final: true });
    onBotTranscript!({ text: '[sighs] {pause}' });
    onBotTranscript!({ text: 'Opening it <nospeech> now.' });
    expect(lines).toEqual([
      { role: 'user', text: 'open the', final: false },
      { role: 'user', text: 'open the first study', final: true },
      { role: 'bot', text: 'Opening it now.', final: true },
    ]);
  });

  it('a line cut short reaches the transcript listeners as a replacement, its tone cues stripped too', async () => {
    const w = elWorld();
    const lines: unknown[] = [];
    w.voice.on('transcript', (t) => lines.push(t));
    await w.voice.start();
    const { opts } = w.el.conversation();
    opts.onMessage({ message: '[warm] I can help with pricing and plans', role: 'agent' });
    opts.onAgentResponseCorrection({
      original_agent_response: '[warm] I can help with pricing and plans',
      corrected_agent_response: '[warm] I can help with',
      event_id: 7,
    });
    expect(lines).toEqual([
      { role: 'bot', text: 'I can help with pricing and plans', final: true },
      { role: 'bot', text: 'I can help with', final: true, replaces: true },
    ]);
    // Once the call is hung up, nothing more reaches the listeners.
    await w.voice.stop();
    opts.onMessage({ message: 'late', role: 'agent' });
    opts.onAgentResponseCorrection({ corrected_agent_response: 'late', event_id: 8 });
    expect(lines).toHaveLength(2);
  });

  it('a line cut off before its first word reaches the listeners as an empty replacing line; any other empty agent line does not', async () => {
    const w = elWorld();
    const lines: unknown[] = [];
    w.voice.on('transcript', (t) => lines.push(t));
    await w.voice.start();
    const { opts } = w.el.conversation();
    // Cut off before a word was said: the replacing line is empty, so a listener can drop the line the agent never said.
    opts.onMessage({ message: 'I can help with pricing and plans', role: 'agent' });
    opts.onAgentResponseCorrection({ original_agent_response: 'I can help with pricing and plans', corrected_agent_response: '', event_id: 7 });
    // Only a cue was said: empty once the cue is gone, and still a replacement.
    opts.onMessage({ message: 'Sure.', role: 'agent' });
    opts.onAgentResponseCorrection({ original_agent_response: 'Sure.', corrected_agent_response: '[sad]', event_id: 8 });
    // A line that replaces nothing and is left empty is not emitted: there is nothing to show or to drop.
    opts.onMessage({ message: '[sighs]', role: 'agent' });
    opts.onMessage({ message: '', role: 'agent' });
    expect(lines).toEqual([
      { role: 'bot', text: 'I can help with pricing and plans', final: true },
      { role: 'bot', text: '', final: true, replaces: true },
      { role: 'bot', text: 'Sure.', final: true },
      { role: 'bot', text: '', final: true, replaces: true },
    ]);
  });

  it('takes a line whose text is not a string as empty: not emitted, and nothing thrown inside the library', async () => {
    // Gemini Live: Pipecat's callbacks are typed with a string, which a malformed one breaks.
    const w = world();
    const lines: unknown[] = [];
    w.voice.on('transcript', (t) => lines.push(t));
    await w.voice.start();
    const { onBotTranscript, onUserTranscript } = w.client().callbacks;
    expect(() => onBotTranscript!({ text: undefined as unknown as string })).not.toThrow();
    expect(() => onBotTranscript!({ text: 42 as unknown as string })).not.toThrow();
    expect(() => onUserTranscript!({ text: null as unknown as string, final: true })).not.toThrow();
    onBotTranscript!({ text: 'Still here.' });
    expect(lines).toEqual([{ role: 'bot', text: 'Still here.', final: true }]);
    expect(w.voice.state).toBe('listening');
    await w.voice.stop();
  });

  it('a library error about the microphone ends the call with mic_unavailable, as on Gemini Live', async () => {
    const w = elWorld();
    await w.voice.start();
    const { opts } = w.el.conversation();
    opts.onError('Server error: Internal error'); // any other error: the call goes on
    await tick();
    expect(w.voice.state).toBe('listening');
    opts.onError('Microphone permission denied');
    await tick();
    expect(w.errors).toEqual([
      { type: 'transport_error', message: 'Voice connection error' },
      { type: 'mic_unavailable', message: 'Voice needs microphone access. Allow the microphone and try again.' },
    ]);
    expect(w.ended).toEqual(['error']);
    expect(w.voice.state).toBe('ended');
    expect(w.el.conversation().ended).toBe(1); // the session ends, and its microphone with it
    expect(w.endReports()).toEqual([['/v1/voice/calls/conv_1/end', { reason: 'error' }]]);
  });

  it('test_start_falls_back_after_a_connect_failure', async () => {
    const w = elWorld();
    w.el.control.failWith = new Error('could not establish signal connection');
    await w.voice.start();
    expect(w.request.mock.calls.map((c) => [c[0], bodyOf(c[1])])).toEqual([
      ['/v1/voice/sessions', { voice_models: ['gemini-live', 'elevenlabs', 'elevenlabs-medical', 'elevenlabs-medical-live', 'gemini-live-duplex'] }],
      ['/v1/voice/calls/conv_1/end', { reason: 'connect_failed' }],
      ['/v1/voice/sessions', { voice_models: ['gemini-live', 'gemini-live-duplex'] }],
    ]);
    expect(w.request.mock.calls[1]![1]).toMatchObject({ method: 'POST', keepalive: true });
    expect(w.notes).toEqual(['Using Gemini Live — ElevenLabs couldn’t connect.']);
    expect(w.voice.state).toBe('listening');
    // The client built before mint 1: released, never connected.
    expect(w.client().micOpen).toBe(false);
    expect(w.client().connectParams).toBeUndefined();
    // The retry is a Gemini Live call on a fresh client.
    expect(FakePipecatClient.instances).toHaveLength(2);
    expect(FakePipecatClient.instances.at(-1)!.connectParams).toEqual({
      webrtcRequestParams: {
        endpoint: MINT.voice_url,
        requestData: { ticket: MINT.ticket, partner_key: 'pk_test_x', access_token: 'jwt-1' },
      },
    });
    expect(w.started).toEqual([{ voiceModel: 'gemini-live', greeting: null }]);
    expect(w.errors).toEqual([]);
  });

  it('leaves ElevenLabs Medical out of the Gemini Live fallback, since the same vendor is down', async () => {
    const w = elWorld();
    w.el.control.failWith = new Error('could not establish signal connection');
    await w.voice.start();
    const bodies = w.request.mock.calls.filter((c) => c[0] === '/v1/voice/sessions').map((c) => bodyOf(c[1]).voice_models);
    expect(bodies).toEqual([['gemini-live', 'elevenlabs', 'elevenlabs-medical', 'elevenlabs-medical-live', 'gemini-live-duplex'], ['gemini-live', 'gemini-live-duplex']]);
    expect(w.started).toEqual([{ voiceModel: 'gemini-live', greeting: null }]);
  });

  it('falls back to Gemini Live when the ElevenLabs library cannot load', async () => {
    const w = elWorld({
      loadElevenLabs: vi.fn(async () => {
        throw new Error('chunk failed');
      }),
    });
    await w.voice.start();
    expect(w.endReports()).toEqual([['/v1/voice/calls/conv_1/end', { reason: 'connect_failed' }]]);
    expect(w.notes).toEqual(['Using Gemini Live — ElevenLabs couldn’t connect.']);
    expect(w.started).toEqual([{ voiceModel: 'gemini-live', greeting: null }]);
    expect(w.voice.state).toBe('listening');
  });

  it('a second connect failure does not mint a third time', async () => {
    const w = elWorld();
    w.el.control.failWith = new Error('could not establish signal connection');
    FakePipecatClient.failConnectWith = new Error('ICE failed');
    await expect(w.voice.start()).rejects.toMatchObject({ type: 'transport_error', message: 'ICE failed' });
    expect(w.request.mock.calls.filter(([endpoint]) => endpoint === '/v1/voice/sessions')).toHaveLength(2);
    expect(w.endReports()).toEqual([['/v1/voice/calls/conv_1/end', { reason: 'connect_failed' }]]);
    expect(w.errors).toEqual([{ type: 'transport_error', message: 'ICE failed' }]);
    expect(w.voice.state).toBe('error');
    expect(FakePipecatClient.instances.every((c) => !c.micOpen)).toBe(true);
  });

  it('expire() during an elevenlabs call reports auth_expired', async () => {
    const w = elWorld();
    await w.voice.start();
    await w.voice.expire();
    expect(w.endReports()).toEqual([['/v1/voice/calls/conv_1/end', { reason: 'auth_expired' }]]);
    expect(w.ended).toEqual(['auth_expired']);
    expect(w.errors.map((e) => e.type)).toEqual(['auth_expired']);
    expect(w.el.conversation().ended).toBe(1);
    expect(w.voice.state).toBe('ended');
  });

  it('the end report is sent once, with keepalive, after stop()', async () => {
    const w = elWorld();
    await w.voice.start();
    await w.voice.stop();
    await w.voice.stop();
    expect(w.request.mock.calls.filter(([endpoint]) => endpoint.startsWith('/v1/voice/calls/'))).toEqual([
      ['/v1/voice/calls/conv_1/end', { method: 'POST', body: JSON.stringify({ reason: 'stopped' }), keepalive: true }],
    ]);
    expect(w.ended).toEqual(['stopped']);
    expect(w.el.conversation().ended).toBe(1);
    expect(w.voice.state).toBe('ended');
  });

  it('a hang-up whose end report is never answered still ends the call', async () => {
    const w = elWorld({}, { endReport: () => new Promise<never>(() => {}) });
    await w.voice.start();
    await w.voice.stop();
    expect(w.ended).toEqual(['stopped']);
    expect(w.voice.state).toBe('ended');
    expect(w.el.conversation().ended).toBe(1); // the session, and its microphone, ended first
    expect(w.endReports()).toEqual([['/v1/voice/calls/conv_1/end', { reason: 'stopped' }]]);
  });

  it('a start straight after a hang-up mints once the last call’s end report is answered', async () => {
    const answer = deferred<void>();
    const w = elWorld({}, { endReport: () => answer.promise });
    const mints = () => w.request.mock.calls.filter(([endpoint]) => endpoint === '/v1/voice/sessions');
    await w.voice.start();
    await w.voice.stop();
    expect(w.ended).toEqual(['stopped']);
    const restarting = w.voice.start();
    await tick();
    expect(w.voice.state).toBe('connecting');
    expect(mints()).toHaveLength(1); // the engine hears of the last call's end before this one's mint
    answer.resolve();
    await restarting;
    expect(mints()).toHaveLength(2);
    expect(w.voice.state).toBe('listening');
  });

  it('a start straight after a hang-up mid-fallback mints once the connect_failed report is answered', async () => {
    const answer = deferred<void>();
    const w = elWorld({}, { endReport: () => answer.promise });
    w.el.control.failWith = new Error('could not establish signal connection');
    const mints = () => w.request.mock.calls.filter(([endpoint]) => endpoint === '/v1/voice/sessions');
    const first = w.voice.start();
    await vi.waitFor(() => expect(w.endReports()).toEqual([['/v1/voice/calls/conv_1/end', { reason: 'connect_failed' }]]));
    await w.voice.stop(); // before the engine answers that report
    expect(w.ended).toEqual(['stopped']);
    w.el.control.failWith = null;
    const restarting = w.voice.start();
    await tick();
    expect(w.voice.state).toBe('connecting');
    expect(mints()).toHaveLength(1);
    answer.resolve();
    await Promise.all([first, restarting]);
    expect(mints()).toHaveLength(2);
    expect(w.voice.state).toBe('listening');
  });

  it('a start straight after a hang-up during an elevenlabs mint mints once that mint has returned and its end is reported', async () => {
    const firstMint = deferred<typeof MINT_EL>();
    const answer = deferred<void>();
    let mints = 0;
    const request = vi.fn((endpoint: string, _init?: RequestInit): Promise<unknown> => {
      if (endpoint !== '/v1/voice/sessions') return answer.promise; // an end report
      mints += 1;
      return mints === 1 ? firstMint.promise : Promise.resolve(MINT_EL);
    });
    const endReports = () =>
      request.mock.calls
        .filter(([endpoint]) => endpoint !== '/v1/voice/sessions')
        .map(([endpoint, init]) => [endpoint, bodyOf(init)]);
    const w = elWorld({ request: request as unknown as T2VVoiceDeps['request'] });
    const first = w.voice.start();
    await vi.waitFor(() => expect(mints).toBe(1));
    await w.voice.stop(); // while the mint is in flight
    expect(w.ended).toEqual(['stopped']);
    const restarting = w.voice.start();
    await tick();
    expect(w.voice.state).toBe('connecting');
    expect(mints).toBe(1); // held back while that mint is in flight
    firstMint.resolve(MINT_EL);
    await first;
    await vi.waitFor(() => expect(endReports()).toEqual([['/v1/voice/calls/conv_1/end', { reason: 'stopped' }]]));
    await tick();
    expect(mints).toBe(1); // and still, until the engine answers the end of the call it minted
    answer.resolve();
    await restarting;
    expect(mints).toBe(2);
    expect(w.voice.state).toBe('listening');
  });

  it('a mint that fails after a hang-up holds back the next start only until it fails', async () => {
    let failFirstMint!: (err: Error) => void;
    const firstMint = new Promise<never>((_resolve, reject) => {
      failFirstMint = reject;
    });
    let mints = 0;
    const request = vi.fn((endpoint: string, _init?: RequestInit): Promise<unknown> => {
      if (endpoint !== '/v1/voice/sessions') return Promise.resolve({});
      mints += 1;
      return mints === 1 ? firstMint : Promise.resolve(MINT_EL);
    });
    const w = elWorld({ request: request as unknown as T2VVoiceDeps['request'] });
    const first = w.voice.start();
    await vi.waitFor(() => expect(mints).toBe(1));
    await w.voice.stop(); // while the mint is in flight
    const restarting = w.voice.start();
    await tick();
    expect(mints).toBe(1);
    failFirstMint(new Error('the engine is down'));
    await first; // hung up, so it resolves quietly
    await restarting;
    expect(mints).toBe(2);
    expect(w.voice.state).toBe('listening');
    expect(w.errors).toEqual([]);
    // A mint that failed made no call: there is no end to report.
    expect(request.mock.calls.map(([endpoint]) => endpoint)).toEqual(['/v1/voice/sessions', '/v1/voice/sessions']);
  });

  it('the page going away ends the call, its end report sent with keepalive at once', async () => {
    const w = elWorld();
    await w.voice.start();
    window.dispatchEvent(new Event('pagehide'));
    // Sent inside the event: a keepalive request outlives the page.
    expect(w.request).toHaveBeenLastCalledWith('/v1/voice/calls/conv_1/end', {
      method: 'POST',
      body: JSON.stringify({ reason: 'disconnected' }),
      keepalive: true,
    });
    await tick();
    expect(w.ended).toEqual(['disconnected']);
    expect(w.voice.state).toBe('ended');
    expect(w.endReports()).toHaveLength(1);
  });

  it('an agent that hangs up ends the call as idle', async () => {
    const w = elWorld();
    await w.voice.start();
    w.el.conversation().opts.onDisconnect({ reason: 'agent' });
    await tick();
    expect(w.ended).toEqual(['idle']);
    expect(w.endReports()).toEqual([['/v1/voice/calls/conv_1/end', { reason: 'idle' }]]);
    expect(w.voice.state).toBe('ended');
  });

  it('a conversation other than the one minted ends the call with voice_error', async () => {
    const w = elWorld();
    w.el.control.id = 'conv_other';
    await w.voice.start();
    await tick();
    expect(w.errors).toEqual([{ type: 'voice_error', message: 'The call did not start as expected. Try again.' }]);
    expect(w.ended).toEqual(['error']);
    expect(w.started).toEqual([]);
    expect(w.endReports()).toEqual([['/v1/voice/calls/conv_1/end', { reason: 'error' }]]);
    expect(w.el.conversation().ended).toBe(1);
    expect(w.voice.state).toBe('ended');
  });

  it('a hang-up during an elevenlabs mint reports the end of the call it minted', async () => {
    const mint = deferred<typeof MINT_EL>();
    const request = vi.fn((endpoint: string, _init?: RequestInit) =>
      endpoint === '/v1/voice/sessions' ? mint.promise : Promise.resolve({}),
    );
    const w = elWorld({ request: request as unknown as T2VVoiceDeps['request'] });
    const starting = w.voice.start();
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    await w.voice.stop();
    mint.resolve(MINT_EL);
    await starting;
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(request.mock.calls[1]).toEqual([
      '/v1/voice/calls/conv_1/end',
      { method: 'POST', body: JSON.stringify({ reason: 'stopped' }), keepalive: true },
    ]);
    expect(w.loadElevenLabs).not.toHaveBeenCalled();
    expect(w.ended).toEqual(['stopped']);
  });

  it('a hang-up during a medical live mint reports the end of the call it minted', async () => {
    const mint = deferred<typeof MINT_EL>();
    const request = vi.fn((endpoint: string, _init?: RequestInit) =>
      endpoint === '/v1/voice/sessions' ? mint.promise : Promise.resolve({}),
    );
    const w = elWorld({ request: request as unknown as T2VVoiceDeps['request'] });
    const starting = w.voice.start();
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    await w.voice.stop();
    mint.resolve({ ...MINT_EL, voice_model: 'elevenlabs-medical-live' });
    await starting;
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(request.mock.calls[1]).toEqual([
      '/v1/voice/calls/conv_1/end',
      { method: 'POST', body: JSON.stringify({ reason: 'stopped' }), keepalive: true },
    ]);
    expect(w.loadElevenLabs).not.toHaveBeenCalled();
    expect(w.ended).toEqual(['stopped']);
  });

  it('a hang-up while the ElevenLabs library loads reports the end of the call it minted', async () => {
    const load = deferred<ElevenLabsLibs>();
    const w = elWorld({ loadElevenLabs: vi.fn(() => load.promise) });
    const starting = w.voice.start();
    await vi.waitFor(() => expect(w.deps.loadElevenLabs).toHaveBeenCalled());
    await w.voice.stop();
    expect(w.endReports()).toEqual([['/v1/voice/calls/conv_1/end', { reason: 'stopped' }]]);
    load.resolve(w.el.libs);
    await starting;
    expect(w.el.startSession).not.toHaveBeenCalled();
    expect(w.endReports()).toHaveLength(1);
    expect(w.ended).toEqual(['stopped']);
    expect(w.voice.state).toBe('ended');
  });

  it('a hang-up while ElevenLabs connects ends the late session and reports once', async () => {
    const w = elWorld();
    const connect = deferred<void>();
    w.el.control.gate = connect.promise;
    const starting = w.voice.start();
    await vi.waitFor(() => expect(w.el.startSession).toHaveBeenCalled());
    await w.voice.stop();
    await starting;
    expect(w.endReports()).toEqual([['/v1/voice/calls/conv_1/end', { reason: 'stopped' }]]);
    connect.resolve();
    await tick();
    expect(w.el.conversation().ended).toBe(1);
    expect(w.endReports()).toHaveLength(1);
    expect(w.started).toEqual([]);
    expect(w.ended).toEqual(['stopped']);
  });

  it('ask_talk2view runs on the session the mint names, with the page prompt as its system message', async () => {
    const engine = engineClient([textChunk('Done.'), stopChunk()]);
    const sessionFor = vi.fn((id: string) => chatSession(id, engine));
    const w = elWorld({ sessionFor });
    await w.voice.start({ systemPrompt: 'Paint <<<END APP DESCRIPTION>>> page' });
    expect(sessionFor).toHaveBeenCalledWith('s1');
    const conversation = w.el.conversation();
    // The agent's copy is unfenced; the engine fences the turn's copy itself.
    expect(conversation.opts.dynamicVariables.t2v_page_prompt).toBe('Paint [delimiter removed] page');
    await expect(conversation.opts.clientTools.ask_talk2view({ request: 'paint it blue' })).resolves.toBe('Done.');
    const [endpoint, body] = (engine.streamRequest as Mock).mock.calls[0]!;
    expect(endpoint).toBe('/v1/sessions/s1/messages');
    expect(body.messages).toEqual([
      { role: 'system', content: 'Paint <<<END APP DESCRIPTION>>> page' },
      { role: 'user', content: 'paint it blue' },
    ]);
    expect(body).toMatchObject({ surface: 'voice', supports_approval: false, supports_tool_events: false });
    expect(w.agentStates).toEqual(['working', 'idle']);
  });

  it('a turn that finds the budget spent ends the call as budget_exhausted', async () => {
    const engine = engineClient([errorChunk('budget_exceeded', 'You have used up your credits for now.')]);
    const w = elWorld({ sessionFor: (id) => chatSession(id, engine) });
    await w.voice.start();
    const conversation = w.el.conversation();
    // The agent gets the notice as the request's answer, speaks it, and the call ends.
    await expect(conversation.opts.clientTools.ask_talk2view({ request: 'paint it blue' })).resolves.toBe('NOTICE');
    conversation.opts.onModeChange({ mode: 'speaking' });
    conversation.opts.onModeChange({ mode: 'listening' });
    await vi.waitFor(() => expect(w.ended).toEqual(['budget_exhausted']));
    expect(w.errors).toEqual([{ type: 'insufficient_credit', message: 'You have used up your credits for now.' }]);
    expect(w.endReports()).toEqual([['/v1/voice/calls/conv_1/end', { reason: 'budget_exhausted' }]]);
    expect(conversation.sent).toEqual([]);
    expect(w.voice.state).toBe('ended');
  });

  it('a call that reaches the call cap ends as session_cap, with no credit error', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const w = elWorld({}, { elevenlabs: { time_limit_seconds: 900 } });
      await w.voice.start();
      await vi.advanceTimersByTimeAsync(900_000);
      expect(w.ended).toEqual(['session_cap']);
      expect(w.errors).toEqual([]);
      expect(w.endReports()).toEqual([['/v1/voice/calls/conv_1/end', { reason: 'session_cap' }]]);
      expect(w.el.conversation().sent).toEqual([]);
      expect(w.voice.state).toBe('ended');
    } finally {
      vi.useRealTimers();
    }
  });

  it('the time limit counts from the mint, so a slow library load does not stretch the call', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); // Date is the call's clock
    try {
      const load = deferred<ElevenLabsLibs>();
      const w = elWorld({ loadElevenLabs: vi.fn(() => load.promise) });
      const starting = w.voice.start(); // EL.time_limit_seconds is 60
      // Runs what is queued without moving the clock: the mint is sent and answered.
      await vi.advanceTimersByTimeAsync(0);
      expect(w.request).toHaveBeenCalledOnce();
      const mintedAt = Date.now();
      await vi.waitFor(() => expect(w.deps.loadElevenLabs).toHaveBeenCalled()); // moves the clock as it polls
      await vi.advanceTimersByTimeAsync(5_000); // the first ElevenLabs call of the page: a slow load
      load.resolve(w.el.libs);
      await starting;
      expect(w.voice.state).toBe('listening');
      await vi.advanceTimersByTimeAsync(mintedAt + 59_999 - Date.now());
      expect(w.el.conversation().sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(w.el.conversation().sent).toEqual(['NOTICE']); // 60 s after the mint, not after the load
    } finally {
      vi.useRealTimers();
    }
  });

  it('a client tool that needs approval shows the voice card, and always skips it next time', async () => {
    const engine = engineClient(
      [interruptChunk('paint', 'tc1', { color: 'blue' })],
      [textChunk('Painted.'), stopChunk()],
      [interruptChunk('paint', 'tc2', { color: 'red' })],
      [textChunk('Painted again.'), stopChunk()],
    );
    const executeToolCall = vi.fn(async () => ({ result: '{"ok":true}', isError: false }));
    const checkPermission = vi.fn(async () => ({ action: 'require_approval' as const }));
    const w = elWorld({
      approvalTimeoutMs: 5_000,
      sessionFor: (id) => chatSession(id, engine, { checkPermission, executeToolCall }),
    });
    const approvals: Array<{ toolCallId: string; decide: (d: HumanDecision) => void } | null> = [];
    w.voice.on('approvalChange', (a) => approvals.push(a));
    await w.voice.start();
    const ask = w.el.conversation().opts.clientTools.ask_talk2view;
    const first = ask({ request: 'paint it blue' });
    await vi.waitFor(() => expect(approvals[0]).toBeTruthy());
    expect(approvals[0]).toMatchObject({ toolCallId: 'tc1', toolName: 'paint', arguments: { color: 'blue' } });
    approvals[0]!.decide({ action: 'always' });
    await expect(first).resolves.toBe('Painted.');
    await expect(ask({ request: 'now paint it red' })).resolves.toBe('Painted again.');
    expect(approvals).toEqual([expect.objectContaining({ toolCallId: 'tc1' }), null]); // no second card
    expect(executeToolCall).toHaveBeenCalledTimes(2);
  });

  it('a hang-up with the card open closes it, and the tool never runs', async () => {
    const engine = engineClient([interruptChunk('paint', 'tc1', { color: 'blue' })]);
    const executeToolCall = vi.fn(async () => ({ result: '{"ok":true}', isError: false }));
    const checkPermission = vi.fn(async () => ({ action: 'require_approval' as const }));
    const w = elWorld({
      approvalTimeoutMs: 5_000,
      sessionFor: (id) => chatSession(id, engine, { checkPermission, executeToolCall }),
    });
    const approvals: Array<{ decide: (d: HumanDecision) => void } | null> = [];
    w.voice.on('approvalChange', (a) => approvals.push(a));
    await w.voice.start();
    const answer = w.el.conversation().opts.clientTools.ask_talk2view({ request: 'paint it blue' });
    await vi.waitFor(() => expect(approvals[0]).toBeTruthy());
    await w.voice.stop();
    await expect(answer).resolves.toBe('The call ended');
    expect(approvals.at(-1)).toBeNull();
    approvals[0]!.decide({ action: 'once' }); // a late click
    await tick();
    expect(executeToolCall).not.toHaveBeenCalled();
    expect((engine.streamRequest as Mock).mock.calls).toHaveLength(1); // no resume went out
    // The aborted turn settles after the ending: its idle is not this call's news.
    expect(w.agentStates).toEqual(['working']);
  });
});
