# @talk2view/sdk

Add AI-powered natural language control to any application. Talk2View's SDK handles authentication, tool registration, streaming chat, and the interrupt/resume cycle for client-side tool execution.

## Installation

```bash
npm install @talk2view/sdk
```

You need a partner key. Talk2View is in private beta:
**[request a partner key](https://talk2view.com/resources/contact?subject=partner-key)**.
You get one key, `pk_live_…`, a public identifier that is safe to ship in a
browser bundle; see [Partner Keys](#partner-keys) and the docs at
[docs.talk2view.com](https://docs.talk2view.com).

## Intended use and data handling

Talk2View is for education, research and general information. It is not a
medical device: it is not regulated or approved as one, and it must not be used
to diagnose or treat any condition or to make clinical decisions. Its answers
come from AI models and can be wrong.

Do not send protected health information (PHI), or any other data that can
identify a patient, through the SDK. What end-users type, attach or say, and
what your tools return, is passed to third-party AI providers, and Talk2View
has no safeguard that detects, redacts or blocks such data.

The [Terms of Use](https://talk2view.com/legal/terms-of-use) and the
[Privacy Policy](https://talk2view.com/legal/privacy-policy) say this in full.

## Chat UI

Three lines to a working chat. `@talk2view/sdk/chat` is the branded Talk2View
chat, packaged: your app needs no Tailwind, no PostCSS, no shadcn and no copied
component files.

```tsx
import { Talk2ViewChat } from '@talk2view/sdk/chat';
import '@talk2view/sdk/chat.css';

<Talk2ViewChat partnerKey="pk_live_…" tools={tools} welcome={{ suggestions: ['What can you do?'] }} />
```

That is the full pane: sign-in, streaming replies, attachments, dictation,
Settings, earlier conversations (kept in the end-user's browser) and tool
approvals. Give it a parent with a height — it fills its box.

For a floating chat instead — a mark in the corner of the page, a popover on a
desktop, a full-screen sheet on a phone:

```tsx
import { Talk2ViewChatLauncher } from '@talk2view/sdk/chat';
import '@talk2view/sdk/chat.css';

<Talk2ViewChatLauncher partnerKey="pk_live_…" tools={tools} label="Ask Talk2View" />
```

Theming is the custom properties on `.t2v-chat` (`--radius`, `--primary`, the
rest); dark mode is `className="dark"`. The chat fetches nothing at runtime but
your Talk2View engine — no fonts, no CDN — and uses your page's font unless you
pass `fontFamily`. Voice is the exception; see
[What loads at runtime](#what-loads-at-runtime).

**It is large: 377.4 KB gzip, excluding React.** A consumer who never imports
`/chat` pays none of it.

**Voice.** For partners with the realtime voice agent enabled, the launcher
shows a microphone beside the mark: press to talk, press again to hang up. The
agent uses the same tools, permissions and approval card as the chat. A voice
call runs on the voice model the end-user and the partner chose, Gemini Live,
ElevenLabs or ElevenLabs Medical. While it runs,
[call captions](https://github.com/Talk2View/talk2view-typescript/blob/main/docs/voice.md#call-captions)
show what both sides say above the button, stored nowhere and cleared when the
call ends; `features={{ callCaptions: false }}` turns them off. Standalone it is
`<VoiceButton client={t2v} />`; without a UI it is
`t2v.voice`. Each voice model reaches its own hosts, so a Content Security Policy
has to allow the ones you offer. See
**[`docs/voice.md`](https://github.com/Talk2View/talk2view-typescript/blob/main/docs/voice.md)**.

Everything else — the full prop table, theming tokens, the launcher in a hostile
page, CSP, Next.js — is in
**[`docs/chat.md`](https://github.com/Talk2View/talk2view-typescript/blob/main/docs/chat.md)**, which also
ships inside the package. A runnable example with no Tailwind in the host is in
[`examples/react-chat`](https://github.com/Talk2View/talk2view-typescript/tree/main/examples/react-chat).

## Quick Start

### React — the packaged chat (recommended)

The three lines at the top of this README are the whole integration. Everything
below shows the layers underneath, for apps that want their own UI.

### React — the previous panel (`/ui`, deprecated)

> **Deprecated.** `/ui` still works and is still supported, but new
> integrations should use [`@talk2view/sdk/chat`](#chat-ui). It is kept for the
> apps already on it.

```tsx
import { Talk2View, ChatPanel } from '@talk2view/sdk/ui';
import type { ClientTool } from '@talk2view/sdk';

const tools: ClientTool[] = [
  {
    name: 'set_color',
    description: 'Set the background color of the canvas',
    parameters: {
      type: 'object',
      properties: {
        color: { type: 'string', description: 'CSS color value' },
      },
      required: ['color'],
    },
    execute: async (args) => {
      document.body.style.backgroundColor = args.color as string;
      return JSON.stringify({ success: true, color: args.color });
    },
  },
];

function App() {
  return (
    <Talk2View partnerKey="pk_live_..." tools={tools} systemPrompt="You control a canvas.">
      <ChatPanel />
    </Talk2View>
  );
}
```

That's it. `<Talk2View>` registers your tools and holds the chat state; `<ChatPanel>` is the UI — sign-in, streaming replies, tool calls and approvals. Both come from `@talk2view/sdk/ui`, and `<ChatPanel>` must be inside `<Talk2View>`.

> `/ui` is smaller than the packaged chat (41.9 KB gzip against 377.4, plus
> syntax highlighting loaded on demand) and has no assistant-ui in it, which is
> why it is still here.

A logged-out visitor can chat as a guest, with no account, only where guest access is on for your partner key. It is off by default: switch it on under **Settings → Anonymous access** in the dashboard. Guest sign-in also needs a CAPTCHA check by default, which the SDK does not send, so ask Talk2View to set your key up for guests as well; Talk2View also sets your daily limit on new guests. Otherwise `<ChatPanel>` asks people to sign in. Pass `allowAnonymous={false}` to `<ChatPanel>` to always ask them to sign in first.

### Vanilla JavaScript

The package root exports a `Talk2View` **class** — the framework-agnostic client. It shares a name with the `<Talk2View>` provider component from `/ui` above; if you need both in one file, alias one of them.

```typescript
import { Talk2View } from '@talk2view/sdk';

const t2v = new Talk2View({ partnerKey: 'pk_live_...' });

// 1. Authenticate
await t2v.auth.login('user@example.com', 'password');

// 2. Register tools, then attach their handlers
await t2v.tools.register([
  {
    name: 'get_time',
    description: 'Get the current time',
    parameters: { type: 'object', properties: {} },
  },
]);

t2v.tools.handle('get_time', async () => {
  return new Date().toISOString();
});

// 3. Chat — tool calls are handled automatically
let reply = '';
for await (const event of t2v.chat('What time is it?')) {
  if (event.type === 'text') reply += event.content;
  if (event.type === 'done') console.log(reply);
}
```

---

## Versioning

This package follows semantic versioning, with one qualification that matters
while it is below 1.0: a **minor** version may change behaviour, and a
**patch** never removes or changes anything in the public surface, though it
may add to it — a new optional prop, say. Breaking changes to exports or to
prop shapes are called out in [CHANGELOG.md](CHANGELOG.md) under the release
that makes them.

What counts as the public surface: everything exported from `@talk2view/sdk`,
`/react`, `/chat` and `/assistant-ui`, and the CSS custom properties documented
in [docs/chat.md](https://github.com/Talk2View/talk2view-typescript/blob/main/docs/chat.md). Class names
inside the chat's DOM are not — they are assistant-ui's and ours to change.
`/ui` is deprecated and frozen: it will keep working, and will not gain
anything.

`T2VClient`, `T2VSession` and `TypedEventEmitter` are exported because the
typed surface needs them, not because they are meant to be constructed
directly. Use `Talk2View`.

## Supported environments

- **Node** `^22.14.0 || ^24.0.0 || >=26.0.0`, for builds, tests and server
  rendering. That is the range the package's runtime dependencies declare;
  outside it npm warns `EBADENGINE` on install.
- **ES modules only.** There is no CommonJS build. Node's `require()` of ES
  modules, on by default in the versions above, loads it too.
- **React** 18 or 19, for `/react`, `/ui`, `/assistant-ui` and `/chat`. The
  core client does not use React. The test suite runs on React 19.
- **Browsers.** The packaged chat uses `dvh` units and the `inert` attribute,
  so it needs at least Chrome or Edge 108, Safari 15.5 or Firefox 112. Part of
  its styling also needs CSS nesting, `:has()` and media-query range syntax:
  Chrome and Edge 112, Safari 16.5, Firefox 121. The package's own JavaScript
  is ES2022, not transpiled further. Those versions come from the package's own
  code and stylesheet; its dependencies were not measured, and the browser test
  suites run in current Chromium only.
- **Popup sign-in** (Google and Apple) works in a browser only: it opens a
  window, so it throws in Node and during server rendering. It also needs an
  `https://` website and never runs on `localhost`.

## What loads at runtime

What each entry point fetches once it is running, for your Content Security
Policy. "The engine" is your `baseUrl`, `https://engine.talk2view.com` unless
you set another.

| Entry point | Fetches |
|---|---|
| `@talk2view/sdk` | The engine only. Popup sign-in opens a window on the engine, which hands over to Google or Apple. |
| `/react`, `/assistant-ui` | The engine only. |
| `/chat` | The engine only: no fonts, no CDN, no images (an image in a reply becomes a link). Previews of the files an end-user attaches are `blob:` URLs, so a strict `img-src` needs `blob:`. |
| `/ui` (deprecated) | The engine, the IBM Plex fonts from Google Fonts (`fonts.googleapis.com`, `fonts.gstatic.com`) and the Talk2View logo from `db.talk2view.com`. Code highlighting compiles WebAssembly, which a strict CSP allows with `'wasm-unsafe-eval'`. |
| Voice: `t2v.voice`, `<VoiceButton>`, the launcher's microphone | The engine, and on every call, whichever the voice model, Daily's call engine from `https://c.daily.co`, which runs through `Function()` and starts an audio worklet. Gemini Live adds nothing, and neither does ElevenLabs Medical, which runs over the same connection as Gemini Live and contacts no ElevenLabs host from the browser. ElevenLabs adds `wss://livekit.rtc.elevenlabs.io` and `https://livekit.rtc.elevenlabs.io` only (with a token the engine mints, the client never contacts `api.elevenlabs.io`), and one audio worklet from a `blob:` URL that the call works without. |

So every voice call needs `https://c.daily.co` in `connect-src`, and
`'unsafe-eval'` and `blob:` in `script-src`, an ElevenLabs call included: the
SDK opens the microphone through Daily's library before the engine has chosen
the voice model. Without `https://c.daily.co` or `'unsafe-eval'`, no voice call
starts. If Daily's download fails, its library tries to send an error report to
Daily's own error tracking (Sentry); you can leave that blocked. A Gemini Live
call needs nothing more. An ElevenLabs call adds the two ElevenLabs hosts to
`connect-src`; one that cannot reach them is retried on Gemini Live when the
app offers it. The voice libraries come from your own bundle, loaded on the
first call that uses them: a chat that never starts a call never loads them,
the first voice call loads the Pipecat libraries and Daily's call engine,
whichever the voice model, and only an ElevenLabs call loads ElevenLabs'. The
call's audio travels over WebRTC: for Gemini Live through the ICE servers the
engine hands out for each call, for ElevenLabs through its own LiveKit service.
[`docs/voice.md`](https://github.com/Talk2View/talk2view-typescript/blob/main/docs/voice.md)
has the rest.

## Concepts

### Partner Keys

Every request requires a partner API key (`X-T2V-Partner-Key` header). The SDK attaches this header automatically.

Each partner gets one key, `pk_live_…`, scoped to your application. Talk2View is in private beta: [request a partner key](https://talk2view.com/resources/contact?subject=partner-key).

**Partner keys are public identifiers**, not secrets. They identify your application but do not grant access to user data — every data-accessing request also requires a user JWT. It is safe to include partner keys in client-side bundles, and there is no secret key to keep on a server.

Best practices:
- Inject the key via an environment variable at build time (e.g. `VITE_T2V_PARTNER_KEY`)
- There is no self-serve key creation or rotation. To rotate your key, [contact Talk2View](https://talk2view.com/resources/contact). Rotation issues a new key and retires the old one within about a minute, with no planned overlap, so plan the switch with us

### Two-Tier Authentication

Talk2View uses two layers of auth on every request:

1. **Partner key** — identifies your application
2. **User JWT** — identifies the end-user (obtained via `auth.login()`)

The SDK manages token storage, refresh, and retry automatically.

### Client Tools

Tools are functions that run **in your application**, not on the server. When the AI decides to call a tool:

1. The server pauses the AI agent
2. The server sends a `tool_call` event to your app via SSE
3. Your app executes the tool locally using the registered handler
4. Your app sends the result back to the server (via `/resume`)
5. The server resumes the AI agent with the result

The SDK handles steps 2-5 automatically when you provide an `execute` function on your tools.

### `return_direct`

Tools with `return_direct: true` skip the AI's post-processing step. The tool result is returned directly to the user without the AI rephrasing it. Use this for tools that return UI updates or structured data that doesn't need summarization.

---

## React API

There are four React entry points, and they do different jobs:

- **`@talk2view/sdk/chat`** — the branded Talk2View chat, packaged: `<Talk2ViewChat>` and `<Talk2ViewChatLauncher>`, one stylesheet, nothing to configure. Start here. See [Chat UI](#chat-ui) above and [`docs/chat.md`](https://github.com/Talk2View/talk2view-typescript/blob/main/docs/chat.md).
- **`@talk2view/sdk/ui`** — the previous chat panel, still supported: `<Talk2View>`, `<ChatPanel>`, `<ChatWidget>` and the components they are built from. 41.9 KB gzip against the packaged chat's 377.4, and no assistant-ui.
- **`@talk2view/sdk/react`** — headless: `<T2VProvider>` and hooks, for building your own UI.
- **`@talk2view/sdk/assistant-ui`** — a runtime for [assistant-ui](https://www.assistant-ui.com): render the stock `<Thread />` on Talk2View. See [assistant-ui](#assistant-ui) below.

### `<Talk2View>` (from `/ui`)

The root provider for the UI components. It creates the client, registers your tools, injects the theme, and holds the chat state every `/ui` component reads.

```tsx
<Talk2View
  partnerKey="pk_live_..."          // Required
  tools={myTools}                    // Optional — ClientTool[] (with execute) or schemas
  systemPrompt="You are..."          // Optional — sent with every message
  baseUrl="https://engine.talk2view.com"  // Optional, this is the default
  model="gemini-3.8-flash"           // Optional, falls back to your partner default
  theme={{ accent: '#26C8B8' }}      // Optional
  debug={false}                      // Optional — log to the browser console
>
  {children}
</Talk2View>
```

### `<ChatPanel>` (from `/ui`)

The full chat surface: header, message list, composer, sign-in, tool approvals. It takes its client and state from `<Talk2View>`, so it must be rendered inside one — on its own it throws `useTalk2View must be used within <Talk2View>`. Note that `tools` and `systemPrompt` belong on `<Talk2View>`, not here.

```tsx
<ChatPanel
  welcome={{ heading: 'Ask about this document', suggestions: ['Summarise it'] }}
  allowAnonymous={true}          // Default. false = require sign-in before chatting
  signupUrl="https://..."        // Link shown on the sign-in form
  resetPasswordUrl="https://..." // Adds a "Forgot password?" link
  resetPasswordTarget="_blank"   // Default. '_self' opens in your own app
  describeToolActivity={(name, args) => (name === 'set_color' ? 'Recolouring' : null)}
  isToolDestructive={(name) => name.startsWith('delete_')}
  groupAssistantMessages={false}
/>
```

With `allowAnonymous` on (the default), a logged-out visitor sees the chat, and the SDK tries to start a guest session the first time it needs one. The sign-in form appears instead:

- when `allowAnonymous` is `false`;
- when the engine refuses the guest session: guest access is off for your key (the default), its daily guest limit is spent, or it requires a CAPTCHA, which the SDK does not send;
- when that visitor's guest allowance runs out.

### `<LoginForm>` (from `/ui`)

The sign-in form on its own, if you want to place it yourself. It renders unconditionally — you decide when to show it (check `isAuthenticated` from `useTalk2View()`, the `/ui` hook).

```tsx
<LoginForm
  heading="Sign in"
  subheading="to keep chatting"
  defaultMode="login"            // or 'signup'
  signupUrl="https://talk2view.com/sign-up"
  resetPasswordUrl="https://..."
  termsUrl="https://..."
  privacyUrl="https://..."
/>
```

### `<T2VProvider>` (from `/react`)

The headless provider. Use it when you are building your own UI on the hooks below; `<Talk2View>` already includes it, so you never need both.

```tsx
<T2VProvider
  partnerKey="pk_live_..."   // Required
  baseUrl="https://engine.talk2view.com"  // Optional, this is the default
  model="gemini-3.8-flash"  // Optional, uses your partner default
>
  {children}
</T2VProvider>
```

### `useT2V()`

Access the Talk2View client instance and auth state.

```tsx
const { t2v, user, isAuthenticated } = useT2V();
```

### `useT2VAuth()`

Authentication state and actions.

```tsx
const {
  user,              // User | null
  isAuthenticated,   // boolean
  isLoading,         // boolean
  error,             // string | null
  login,             // (email: string, password: string) => Promise<void>
  signup,            // (email, password) => Promise<{ user, confirmationRequired }>
  logout,            // () => Promise<void>
  clearError,        // () => void
  signInWithGoogle,  // () => Promise<void> — opens the Google sign-in popup
  signInWithApple,   // () => Promise<void> — opens the Apple sign-in popup
  oauthLoading,      // boolean — true while either popup is open
  oauthProvider,     // 'google' | 'apple' | null — which one
  oauthProviders,    // ('google' | 'apple')[] | null — popup sign-ins available on this website; null while loading
} = useT2VAuth();
```

`signup()` resolves to a `SignupOutcome`: `{ user: User | null; confirmationRequired: boolean }`. When your project has email confirmation switched on, `confirmationRequired` is `true` and `user` is `null` until the person clicks the link in their inbox.

Google and Apple sign-in open a popup and work on any `https://` website, with nothing to configure — your users have Talk2View accounts, and the sign-in form is the same in every app. Your publishable key is public, though, so on a website you have **not** registered your users first see a Talk2View screen naming the site that is asking, and press Continue. Add your site under **Settings → Allowed websites** in the dashboard (the exact `https://` address, nothing after the domain) and that screen goes away; the SDK logs one line to the console when it applies. If your account is set to allow only registered websites, `<LoginForm>` hides the two buttons elsewhere. Popup sign-in never runs on `localhost`; use email and password while developing.

### `useT2VChat()`

Chat state and message sending.

```tsx
const {
  messages,            // DisplayMessage[]
  isLoading,           // boolean — true while streaming
  error,               // string | null
  threadId,            // string | null
  agentStatus,         // { status: string; message: string } | null
  pendingApproval,     // PendingApproval | null — a tool call awaiting a decision
  alwaysAllowedTools,  // ReadonlySet<string> — approved for the rest of the session
  sendMessage,         // (content, { attachments? }) => Promise<void>
  approveToolCall,     // (decision: HumanDecision) => Promise<void>
  retryLastMessage,    // () => Promise<void> — only meaningful while error is set
  stop,                // () => void — ends the reply, keeps the text so far
  clearMessages,       // () => void
  clearError,          // () => void
} = useT2VChat({ systemPrompt: 'You are a helpful assistant.' });
```

When a tool is registered with `permission: true`, the agent pauses and `pendingApproval` fills in. Show it, then call `approveToolCall({ action: 'once' | 'always' | 'deny' })` — `'always'` adds the tool to `alwaysAllowedTools` for the rest of the session. `<ChatPanel>` already does all of this; you only need it when building your own UI.

`DisplayMessage` shape:
```typescript
{
  id: string
  role: 'user' | 'assistant'
  content: string
  timestamp: Date
  isStreaming?: boolean   // true while the assistant is still generating
  attachments?: Attachment[]  // files sent with a user message
  plan?: string           // markdown checklist from the agent's planning tool
  steps?: ToolStep[]      // completed tool calls, rendered as inline steps
}
```

### `useT2VTools()`

Tool registration.

```tsx
const {
  registerTools,     // (tools: ClientTool[]) => Promise<RegisterToolsResponse>
  registeredTools,   // string[] — names of registered tools
  isRegistered,      // boolean
} = useT2VTools();
```

---

## assistant-ui

assistant-ui already has a seam other backends plug into at the runtime level — `@assistant-ui/react-ai-sdk` for the Vercel AI SDK is the well-known example. `useTalk2ViewRuntime` is Talk2View's equivalent: it hands assistant-ui an `AssistantRuntime`, built on `useExternalStoreRuntime`, so the stock `<Thread />` (or the primitives) render Talk2View's messages, client tools, approvals and streaming — with no Talk2View-specific component in the tree.

This is a separate entry point from `/ui` and `/react`. `@assistant-ui/react` is a dependency of this package — installing `@talk2view/sdk` installs it, and you do not add it yourself. It is only *loaded* when you import `@talk2view/sdk/assistant-ui` or `/chat`, so the root, `/react` and `/ui` bundles are unaffected.

**Do not `npm install @assistant-ui/react` separately.** A second copy that npm cannot collapse with ours makes the chat throw `Two copies of @assistant-ui/react are loaded`.

### Install

```bash
npx shadcn@latest init --yes --defaults
npx shadcn@latest add @assistant-ui/thread --yes
```

The `shadcn` commands generate the Thread's source into your own `src/components/` — they're your files, not a Talk2View package, so you can restyle or extend them freely.

One known wrinkle in the registry output at the time of writing: `tooltip-icon-button.tsx` passes `delayDuration={0}` to a `TooltipProvider` whose prop is `delay`. It is inert at runtime, but it fails `tsc`, so if your build type-checks (most Vite templates run `tsc -b && vite build`) change it to `delay={0}` — the example does.

### `useTalk2ViewRuntime`

```tsx
import { AssistantRuntimeProvider } from '@assistant-ui/react';
import { useTalk2ViewRuntime } from '@talk2view/sdk/assistant-ui';

function Chat() {
  const runtime = useTalk2ViewRuntime({ partnerKey: 'pk_live_...', tools });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Thread />
    </AssistantRuntimeProvider>
  );
}
```

`useTalk2ViewRuntime(options)` takes the same connection options as `<T2VProvider>` (`partnerKey`, `baseUrl`, `model`, `debug`, `anonymousAutoStart`) plus `tools`, `systemPrompt` and `reasoningEffort`, and creates its own `Talk2View` client — a new one only when `partnerKey`, `baseUrl`, `debug` or `anonymousAutoStart` changes (`requestTimeout` is read once, at creation). `model` and `reasoningEffort` are sent with each message rather than baked into the client, so an end-user can switch models from a settings screen without losing the chat. `tools` are registered with the engine when their schemas change, compared by value, so an inline array is fine. While nobody is signed in they are only kept in the client: the engine registers tools per end-user, and they go out with the session started for whoever arrives (an account, or a guest).

### `useTalk2ViewRuntimeForClient`

For an app that already has a `Talk2View` client — for example from `<T2VProvider>`, so auth and chat state stay shared with the rest of the app — pass it in instead of creating a second one:

```tsx
import { AssistantRuntimeProvider } from '@assistant-ui/react';
import { useT2V } from '@talk2view/sdk/react';
import { useTalk2ViewRuntimeForClient } from '@talk2view/sdk/assistant-ui';

function Chat() {
  const { t2v } = useT2V(); // from <T2VProvider>
  const runtime = useTalk2ViewRuntimeForClient(t2v, { tools });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Thread />
    </AssistantRuntimeProvider>
  );
}
```

### What maps to what

| assistant-ui | Talk2View SDK |
| --- | --- |
| Streaming replies | `DisplayMessage`s from `t2v.messages`, converted per-message by `toThreadMessage()` |
| Client tools | `tools` registers schemas via `t2v.tools.register()` and handlers via `t2v.tools.handle()` — same as `<Talk2View tools>` |
| Tool approvals | A `PendingApproval` becomes assistant-ui's own approval card (`allow-once` / `allow-always` / `reject-once`, plus a free-form reason); the decision is sent through `t2v.approveToolCall()` |
| Attachments | assistant-ui's `AttachmentAdapter` uploads through `t2v.uploadAttachment()` |
| Stop | assistant-ui's cancel action calls `t2v.stop()` — or, while a tool call is waiting for a decision, denies it with the reason "Cancelled by the user" |
| Retry | assistant-ui's reload action on the **latest turn** — its reply, or the error card when it failed — calls `t2v.retryLastMessage()`; on an older reply it does nothing, because the SDK can only regenerate the last turn |

Four things do not map, on purpose:

- **Editing tool arguments before approval.** The SDK supports it (`HumanDecision.updatedInput`, used by `<ApprovalCard>` in `/ui`), but the stock assistant-ui approval card has no edit-and-resubmit affordance to drive it from — it can only approve, deny, or attach a free-form reason.
- **Sign-in UI.** `useTalk2ViewRuntime` only creates a client and a runtime; there is no `<LoginForm>` equivalent. Where your key allows guests, a logged-out visitor gets a guest session (same default as `<ChatPanel>`); where it does not, the message is not sent and the client emits `anonymousUnavailable`. Building your own sign-in UI, or gating the app before it mounts, is on the partner.
- **The agent's plan.** The planning checklist `<ChatPanel>` shows arrives as a `data` part named `plan` (`{ markdown }`). The stock Thread has no renderer for it, so it is silently not shown; register one to see it: `<MessagePrimitive.Parts components={{ data: { by_name: { plan: PlanView } } }} />`.
- **Editing and deleting sent messages.** The runtime supplies no `onEdit`/`onDelete`, so the stock Thread's pencil on user messages stays disabled. Remove it from your copy of the Thread if you'd rather not show it.

### Bundle size

`<Thread />` and its dependencies are the partner's own assistant-ui bundle, sized however assistant-ui and its registry components size it; `@talk2view/sdk/assistant-ui` itself adds about 1.9 KB gzipped on top (`dist/assistant-ui/{index,convert}.js`, bundled and minified with esbuild, `react`, `react-dom`, `@assistant-ui/react` and the SDK's own `Talk2View` client marked external since a partner already has them).

---

## Core API (framework-agnostic)

### `Talk2View`

Main entry point. Use this directly for vanilla JS or non-React frameworks.

```typescript
const t2v = new Talk2View({
  partnerKey: 'pk_live_...',          // Required
  baseUrl: 'https://engine.talk2view.com', // Optional, this is the default
  model: 'gemini-3.8-flash',         // Optional
});
```

#### `t2v.auth`

```typescript
await t2v.auth.login(email, password)    // Returns User
await t2v.auth.signup(email, password)   // Returns { user, confirmationRequired }
await t2v.auth.logout()
t2v.auth.getUser()                       // Returns User | null
t2v.auth.isAuthenticated()               // Returns boolean

// Subscribe to auth state changes
const unsubscribe = t2v.auth.onAuthStateChange((user) => {
  console.log(user ? 'Logged in' : 'Logged out');
});
unsubscribe(); // stop listening
```

#### `t2v.tools`

Register tool schemas with the server and provide local execution handlers.

```typescript
// Option A: inline execute function
await t2v.tools.register([
  {
    name: 'zoom_in',
    description: 'Zoom the viewport in',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      myApp.zoomIn();
      return JSON.stringify({ success: true });
    },
  },
]);

// Option B: register the schemas, then attach the handlers
await t2v.tools.register([
  {
    name: 'zoom_in',
    description: 'Zoom the viewport in',
    parameters: { type: 'object', properties: {} },
  },
]);

t2v.tools.handle('zoom_in', async () => {
  myApp.zoomIn();
  return JSON.stringify({ success: true });
});

// Check state
t2v.tools.getRegistered()     // ClientToolSchema[]
t2v.tools.hasHandler('zoom_in') // boolean
```

#### `t2v.skills`

Register user-defined skills — knowledge documents the AI agent can discover and load for specialised expertise. Skills are stored client-side and sent to the server per-session.

```typescript
// Fictional data. Never use real patient data.

// Add skills locally
t2v.skills.add({
  name: 'radiology-workflow',
  description: 'Step-by-step radiology reading workflow',
  content: '## Radiology Reading Workflow\n1. Check study metadata\n2. Apply window/level\n...',
});

// Persist to localStorage
t2v.skills.save();

// Register with server (call after session is created)
await t2v.skills.register(t2v.skills.getAll());

// On next page load, restore from localStorage
t2v.skills.load();

// Manage skills
t2v.skills.remove('radiology-workflow');
t2v.skills.getAll();   // UserSkill[]
t2v.skills.clear();    // Remove all
```

Skills merge with partner-defined and built-in skills, and the end-user's win. The packaged chat has a Skills view built in (`features.skills`), so most integrations never call this API directly.

#### `t2v.chat()`

Send a message and stream the response. Tool calls are executed automatically if handlers are registered.

```typescript
for await (const event of t2v.chat('Zoom in please')) {
  switch (event.type) {
    case 'text':
      // Incremental text chunk from the AI
      console.log(event.content);
      break;
    case 'tool_call':
      // A tool was called (already executed automatically)
      console.log(`Called ${event.toolName} with`, event.arguments);
      break;
    case 'done':
      // Stream complete
      console.log('Thread:', event.threadId);
      break;
    case 'error':
      console.error(event.message);
      break;
  }
}
```

#### `t2v.warmUp()`

A new end-user's first AI call is slower than the rest: the engine sets up their
account with the model proxy on first use, which takes a few seconds. Call
`warmUp()` at the first sign they are going to use the chat — their first
keystroke, a tap on the mic — and that setup happens while they are still typing.

```ts
input.addEventListener('input', () => t2v.warmUp(), { once: true });
```

It is safe to call repeatedly (one request per signed-in end-user), never
throws, and is a no-op against an engine that predates it. Don't call it when
the chat merely opens: for a logged-out visitor it starts a guest session
wherever your key allows guests, and each one counts toward your daily guest
limit.

`<ChatWidget>`, `<ChatPanel>` and the assistant-ui runtime already do this.

#### `t2v.clearSession()`

Reset the current session. Clears the thread ID so the next `chat()` call starts a fresh conversation.

```typescript
t2v.clearSession();
```

#### `t2v.listModels()` / `t2v.listAudioModels()`

List available models:

```typescript
const models = await t2v.listModels();         // Chat/completion models
const audioModels = await t2v.listAudioModels(); // Speech-to-text models
```

#### Reasoning effort

Each `listModels()` entry may carry `reasoning_efforts`, `default_reasoning_effort` and `gated_reasoning_efforts`. When they are absent or `null`, the model has no effort control.

Pass `reasoningEffort` (`'low'`, `'medium'` or `'high'`) in `T2VConfig`, in `sendMessage` or `chat` options, to `useT2VChat`, or to `useTalk2ViewRuntime`, and only for a model that lists it. It is sent as `reasoning_effort` beside `model`; when it is not set, nothing is sent and the model's default applies.

`t2v.on('modelGated', ...)` fires when the engine refuses a model, or one effort of it, because it needs a paid plan: that is where an app opens its upgrade screen. `t2v.on('reasoningEffortUnsupported', ...)` fires when the engine refuses an effort the model does not offer.

An effort set in `T2VConfig.reasoningEffort` is sent with every new chat, and with every message that names no model of its own. A retry after a refusal leaves it out once, but the SDK never changes your config: on `modelGated` or `reasoningEffortUnsupported`, change or clear `reasoningEffort` yourself, or the next chat is refused again.

`t2v.on('modelSwitched', (s) => ...)` fires when the model a message or a new chat asked for has been retired and the engine answered with a default instead (the engine's `model_switched` signal). `s.from` is the retired id and `s.to` the model used, with `s.toEffort`, `s.fromName` and `s.toName` when the engine has them; `s.kind` is `'llm'` for the chat model or `'image'` for the image model. For a chat model the SDK then sends `to`, with its effort, wherever it would have sent the retired id: later messages, `retryLastMessage()`, a session recovered mid-turn, and new chats started from `T2VConfig.model`. It does this at send time, for the end-user signed in at the time, and never changes your `T2VConfig`; set `model` there yourself to stop naming the retired one. A new chat always names `T2VConfig.model`, so a retired one there is reported again on each page load, and for each end-user who signs in, whatever model the end-user picked. `<Talk2ViewChat>`, the launcher and `<ChatPanel>` act on a chat-model switch only when the retired model is the one they send: the end-user's stored pick, or, with none stored, the configured model. They then store `to` and its effort as the pick and show a notice of up to two lines, worded by `modelSwitchedNotice(s)`; a switch of another model leaves the pick alone and shows nothing. `preferencesAfterModelSwitch(s, { model })` makes that decision for a picker of your own. Image switches always show the notice. If you drive a `T2VSession` yourself, nothing is substituted for you: read the `model_switched` `ChatEvent` and `session.modelSwitched`, and send `to` from then on.

Old ids ending in `-thinking` or `-thinking-high` keep working as `model` values.

```typescript
const { data } = await t2v.listModels();
const hydrogen = data.find((m) => m.id === 'gemini-4-hydrogen');
if (hydrogen?.reasoning_efforts?.includes('high')) {
  await t2v.sendMessage('Plan the migration.', { model: hydrogen.id, reasoningEffort: 'high' });
}
```

#### `t2v.transcribe()`

Transcribe an audio file using the server's speech-to-text service:

Takes a `FormData`, with the fields the engine's `/v1/audio/transcriptions` endpoint accepts (`file`, `model`, and optionally `language`, `translate_to`, `translation_guidance`):

```typescript
const form = new FormData();
form.append('file', audioBlob, 'recording.webm');
form.append('model', 'faster-whisper-large-turbo-gcp'); // one of listAudioModels()
form.append('language', 'en');        // optional

const result = await t2v.transcribe(form);
console.log(result.text);
```

#### `t2v.completions()`

Send a raw completions request (non-streaming):

```typescript
const response = await t2v.completions({
  messages: [{ role: 'user', content: 'Hello' }],
  model: 'gemini-3.8-flash',
});
```

It needs a signed-in end-user: for a guest the engine answers with a `T2VError`
whose `type` is `sign_in_required`. One call asks for one reply, with
`max_tokens` up to 16384.

To show the reply as it is written, use `t2v.completionsStream()`. It takes the same body and yields `text` and `reasoning` deltas, then one `done` event. `timeout` (ms) bounds the whole stream, and `signal` ends it early:

```typescript
import { CompletionStreamError } from '@talk2view/sdk';

const controller = new AbortController();
try {
  for await (const event of t2v.completionsStream(
    { model: 'gemini-3.8-flash', messages: [{ role: 'user', content: 'Hello' }] },
    { signal: controller.signal, timeout: 120_000 },
  )) {
    if (event.type === 'text') output += event.delta;
    else if (event.type === 'done') console.log(event.finishReason);
  }
} catch (err) {
  // A failure after the stream opens is a CompletionStreamError: errorType is
  // the engine's error type, 'timeout' or 'network'.
  if (err instanceof CompletionStreamError) console.error(err.errorType, err.status);
  else throw err;
}
```

#### `t2v.createSession()` / `t2v.getSession()`

For advanced use cases where you need direct session control. `createSession()`
also registers your tools and the end-user's skills on the new session. They go
in parallel with the session request rather than after it, and a list the
engine already holds on that same session, for the same end-user, is not sent
again.

```typescript
const session = await t2v.createSession();

// Send message and handle events manually
for await (const event of session.sendMessage('Hello')) {
  // ...
}

// Manual tool result submission
for await (const event of session.resumeToolCall(toolCallId, result)) {
  // ...
}
```

---

## Defining Tools

A tool needs a **schema** (so the AI knows when and how to call it) and an **execute function** (so your app can run it locally).

```typescript
import type { ClientTool } from '@talk2view/sdk';

// Fictional data. Never use real patient data.
const myTool: ClientTool = {
  name: 'set_window_level',
  description: 'Set the brightness and contrast of the medical image viewer',
  parameters: {
    type: 'object',
    properties: {
      windowWidth: {
        type: 'number',
        description: 'Contrast range (window width)',
      },
      windowCenter: {
        type: 'number',
        description: 'Brightness level (window center)',
      },
    },
    required: ['windowWidth', 'windowCenter'],
  },
  return_direct: false,  // Let the AI summarize the result (default)
  execute: async (args) => {
    viewer.setWindowLevel(args.windowWidth as number, args.windowCenter as number);
    return JSON.stringify({
      success: true,
      windowWidth: args.windowWidth,
      windowCenter: args.windowCenter,
    });
  },
};
```

### Tool Schema Reference

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | `string` | Yes | Unique tool identifier |
| `description` | `string` | Yes | What the tool does (the AI reads this) |
| `parameters` | `object` | Yes | JSON Schema for the tool's arguments |
| `parameters.properties` | `Record<string, { type, description }>` | Yes | Argument definitions |
| `parameters.required` | `string[]` | No | Required argument names |
| `return_direct` | `boolean` | No | Skip AI post-processing (default: `false`) |
| `timeoutMs` | `number` | No | How long `execute` may run before the call is answered with an error (default: `T2VConfig.toolTimeoutMs`, 60000). `0` or `Infinity` means no limit. Kept on the client, never sent to the engine. |
| `execute` | `(args, context?) => Promise<string>` | Yes* | Local execution handler. `context.signal` aborts when the call times out or the end-user stops the turn. |

*`execute` is required on `ClientTool`. If using `ClientToolSchema` with `t2v.tools.handle()`, provide the handler separately.

### Parameter Types

Supported `type` values in `parameters.properties`:

| Type | Maps to |
|------|---------|
| `'string'` | `string` |
| `'number'` | `number` |
| `'integer'` | `number` |
| `'boolean'` | `boolean` |
| `'array'` | `unknown[]` |
| `'object'` | `Record<string, unknown>` |

Use `enum` to restrict string values:
```typescript
{
  type: 'string',
  description: 'Image orientation',
  enum: ['axial', 'sagittal', 'coronal'],
}
```

### Execute Function

The `execute` function receives the AI's arguments as a `Record<string, unknown>` and must return a `Promise<string>`. The returned string is sent back to the AI as the tool's result.

- Return `JSON.stringify(...)` for structured results
- Throw an error or return an error string if the tool fails — the SDK catches it and sends the message back to the AI as `{ result: '{"error":"..."}', is_error: true }`, so the agent can explain or try something else

### Time limit

A handler that never settles (a request that stalls, a dialog nobody answers) would hold the turn, or a voice reply, open forever. So each call has a time limit: 60 seconds unless the tool's `timeoutMs` or `T2VConfig.toolTimeoutMs` says otherwise, and `0` or `Infinity` turns it off. When it runs out, the agent gets `{"error":"Tool \"name\" timed out after 60 s"}` as an error result, the same shape as a thrown error, and the turn goes on.

The handler's second argument carries an `AbortSignal` that is aborted at that moment (its `reason` is a `TimeoutError` `DOMException`). Whatever the handler returns afterwards is ignored and never sent, so use the signal to stop the work.

The same signal aborts when the end-user stops the turn (the chat's Stop button, `t2v.stop()`, or a `signal` passed to a session's `sendMessage`), with an `AbortError` `DOMException` as its `reason`. The call settles at once as cancelled, and nothing is sent to the engine: the turn is over. A session stream you iterate yourself simply ends.

```typescript
const lookup: ClientTool = {
  name: 'lookup_study',
  description: 'Find a study by its accession number',
  parameters: {
    type: 'object',
    properties: { accession: { type: 'string', description: 'Accession number' } },
    required: ['accession'],
  },
  timeoutMs: 10_000, // this one gives up sooner
  execute: async (args, context) => {
    const res = await fetch(`/api/studies/${args.accession}`, { signal: context?.signal });
    return await res.text();
  },
};
```

The limit covers the handler only. A tool with `permission` waits for the end-user's approval first, and that wait is not counted: in the chat the approval card waits until it is answered, and in a voice call an unanswered card is declined after 25 seconds by its own timer. The handler's limit starts once the call is approved. A `permission` callback is not timed either.

### Progress

A handler that takes a while can tell the end-user how far it has got with `context.progress(update)`. The chat shows the latest update on the tool's running row; updates sent after the call settles are ignored. Every client tool has a running row while its handler runs, whether or not it asked the end-user first. A call that reported nothing is finished as soon as its handler settles. A call that reported progress keeps its row after it settles, with its last update, the bar stopped at the final time and no spinner, until the turn moves on, so a `return_direct` tool's streamed `text` stays on screen until the answer arrives. `t2v.on('toolProgress', ({ toolName, callId, progress }) => ...)` reports the same updates, and `progress: null` once when the call settles.

```typescript
execute: async (args, context) => {
  const startedAt = Date.now();
  context?.progress({ stage: 'render', label: 'Rendering the report', startedAt, expectedSeconds: 90 });
  const report = await renderReport(args);
  return JSON.stringify(report);
},
```

`label` is the text shown. `startedAt` (epoch ms) and `expectedSeconds` add a progress bar with the elapsed and expected time, and a note once the call runs well past it. `text` streams markdown into the row as it arrives. `stage` and `detail` are there for your own use.

---

## Token Storage

The SDK stores auth tokens in `localStorage` (keys prefixed with `talk2view_`). In private browsing or environments without `localStorage`, it falls back to in-memory storage automatically.

Stored keys:
- `talk2view_access_token`
- `talk2view_refresh_token`
- `talk2view_user`
- `talk2view_user_api_key`
- `talk2view_is_anonymous`

On logout, all of these are cleared and a `talk2view_auth_cleared` event is dispatched on `window` for cross-component synchronization.

Logging out leaves the rest of what the SDK keeps in `localStorage`:

- `talk2view_preferences` — Settings choices: model, reasoning effort, dictation (speech-to-text) model and language, font size.
- `t2v_chat_conversations_v1:<partner key>` — the packaged chat's earlier conversations, one bucket per end-user. See [where conversations are kept](https://github.com/Talk2View/talk2view-typescript/blob/main/docs/chat.md#conversations-are-kept-in-this-browser).
- `t2v_user_skills` and `t2v_disabled_skills` — skills saved in the chat's Skills view or with `t2v.skills.save()`. They are not divided by end-user: in the packaged chat, whoever signs in next on that browser sees them and sends them with their chats.
- `t2v-launcher-size`, `t2v-launcher-opened` and `t2v-launcher-colourway` — the launcher's size, whether it has been opened, and the colourway a visitor picked.

### Security Considerations

The SDK stores tokens in `localStorage` for persistence across page reloads. This is a deliberate trade-off — `localStorage` is accessible to any JavaScript running on the same origin, which means XSS vulnerabilities could expose tokens.

To mitigate this:

- **Use a Content Security Policy (CSP)** that restricts script sources to trusted origins
- **Keep token lifetimes short** — the SDK automatically refreshes tokens, so short-lived access tokens limit the window of exposure
- **Always serve your application over HTTPS**
- **Sanitize user-generated content** to prevent XSS injection

**CORS and CSRF:** The engine accepts cross-origin requests from any website (`Access-Control-Allow-Origin: *`), so CORS protects neither your key nor your users. Your key needs no protecting: it is a public identifier. What protects user data is the end-user's sign-in token, which the SDK sends in the `Authorization` header, never in a cookie, so a page on another site cannot make the browser send it.

---

## Rendering model replies

Treat every model reply as untrusted. Prompt injection through web search, documents, email or tool results can make the model write anything. `<ChatPanel>` renders replies as markdown only, and nothing in a reply loads remote content on its own:

- **Raw HTML** in a reply is shown as text, apart from a bare `<br>`, which is kept so a GFM table cell can break a line (a cell can't hold a literal newline).
- **Images** become links (`Image: <alt> (<host>)`) that the end-user can choose to open.
- **Links** open in a new tab with `noopener noreferrer`, and only `http(s)` and `mailto` link destinations are kept.

If you build your own chat UI, render replies the same way:

```tsx
import { renderSafeMarkdown } from '@talk2view/sdk/ui';

<div dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(reply) }} />
```

Never pass model output to `innerHTML` or a markdown library's raw HTML output without it.

Call it in the browser (client components): without a DOM it returns the reply as escaped plain text.

## Chat sessions and deploys

A chat session lives in the engine's memory, so a Talk2View deploy, a restart, or eviction under load can end it. The SDK handles most of that for you:

- **Sending a message:** if the session is gone before the reply has started, the SDK opens a new one, re-registers your tools and resends the turn with the conversation so far — nothing from that turn is lost. It emits `sessionRecovered` with the new session id, which you can log.
- **Answering an approval:** the SDK can't safely resend the tool result, because your handler has already run. It emits one `error` event with `errorType: 'session_lost'` and clears the pending approval, so the end-user can send their message again.
- **Mid-reply or mid-tool-resume:** if the chat session is lost after the reply has started, or while a tool result is being sent back, the SDK reports `session_lost` and doesn't resend, because the tool handler may already have run.

```ts
t2v.on('sessionRecovered', (sessionId) => console.info('reconnected', sessionId));
```

This is why `sendMessage()` and `chat()` take the conversation history: the engine works out which messages are new, so a fresh session continues where the old one stopped.

## Error Handling

The SDK throws typed errors:

| Error Class | When | `err.type` |
|-------------|------|------------|
| `AuthenticationError` | Bad credentials, expired or rejected token | `authentication_error` |
| `PartnerKeyError` | Unknown or inactive partner key | `partner_key_error` |
| `NetworkError` | Network failure, server unreachable, request timed out | `network_error` |
| `T2VError` | Base class — and what everything else arrives as | the engine's own type |
| `SessionError` | Reserved — see below | `session_not_found` |

Every error carries the engine's machine-readable `type`, so `err.type` is the precise test; the classes above are a convenience for the common cases. Types worth knowing that arrive as a plain `T2VError`: `origin_not_allowed` (403 — the request's Origin isn't on your key's allow-list), `not_found` (404), and `rate_limit_exceeded` (429).

Some failures never reach a `catch` at all, because they arrive inside the chat stream rather than as a rejected request: a spent anonymous demo budget comes through as an `error` event with `errorType: 'budget_exceeded'`, which the SDK turns into a `demoLimitReached` event rather than an error state. Listen for that instead of trying to catch it.

**On lost chat sessions:** `SessionError` is reserved for a dedicated engine type that isn't in use yet — today a chat session that no longer exists comes back as a `T2VError` with `type: 'not_found'` and `statusCode: 404`. You shouldn't need to catch it: the SDK recovers the session itself where that is safe, and otherwise reports an `error` event with `errorType: 'session_lost'`. See [Chat sessions and deploys](#chat-sessions-and-deploys).

All errors extend `T2VError`, which exposes `message`, `type`, `statusCode`, `code`, and `detail` (the server's raw diagnostic text, kept out of `message` so it never reaches an end-user by accident). Errors from the engine also carry:

- `requestId`: the engine's id for the failed request, also sent as the `X-Request-Id` header. Quote it when you contact support. A stream `error` event carries it too.
- `retryAfter`: seconds to wait before trying again, when the engine sent `Retry-After` (rate limits and some temporary outages).

Every error type the engine sends, with its status and meaning, is listed at [docs.talk2view.com/errors](https://docs.talk2view.com/errors):

```typescript
import { T2VError, AuthenticationError, NetworkError, PartnerKeyError } from '@talk2view/sdk';

try {
  await t2v.auth.login(email, password);
} catch (err) {
  if (err instanceof AuthenticationError) {
    console.log('Bad credentials');
  } else if (err instanceof NetworkError) {
    console.log('Server unreachable');
  } else if (err instanceof PartnerKeyError) {
    console.log('Check your partner key:', err.message);
  } else if (err instanceof T2VError) {
    // Branch on err.type; quote err.requestId to support.
    console.log(`Error [${err.type}]: ${err.message} (HTTP ${err.statusCode}, request ${err.requestId})`);
  }
}
```

**Rate limiting:** The server may return HTTP 429 when rate limits are exceeded. This surfaces as a `T2VError` with `statusCode: 429` and, when the engine says how long to wait, `retryAfter` in seconds. The SDK does not retry for you; wait at least `retryAfter` before trying again.

In React, the hooks catch errors internally and expose them via the `error` state:

```tsx
const { error, clearError } = useT2VAuth();
const { error: chatError } = useT2VChat({ systemPrompt: '...' });
// error is a string message, not a thrown exception
```

---

## Configuration

### `T2VConfig`

| Property | Type | Required | Default | Description |
|----------|------|----------|---------|-------------|
| `partnerKey` | `string` | Yes | — | Your partner API key |
| `baseUrl` | `string` | No | `'https://engine.talk2view.com'` | Talk2View engine URL |
| `model` | `string` | No | Server default | LLM model to use |
| `reasoningEffort` | `'low' \| 'medium' \| 'high'` | No | The model's default | Reasoning effort sent with `model`. Set it only for a model whose `listModels()` entry lists it. |
| `requestTimeout` | `number` | No | `30000` | HTTP request timeout in ms. Does not apply to SSE streams after connection. |
| `toolTimeoutMs` | `number` | No | `60000` | How long a client tool's handler may run before the call is answered with an error result. A tool's own `timeoutMs` overrides it; `0` or `Infinity` means no limit. See [Time limit](#time-limit). |
| `anonymousAutoStart` | `boolean` | No | `true` | When nobody is signed in, try to start a guest session the first time a call needs one (sending, uploading, transcribing, listing models, `warmUp()`, voice). It succeeds only where your key allows guests; a refusal emits `anonymousUnavailable`. Set `false` to require sign-in. |
| `debug` | `boolean` | No | `false` | Log streaming events, tool calls, history and state changes to the console. |

---

## System Prompts

System prompts set the AI's behavior and context for your application. Pass one to `<Talk2View>` (the UI components) or to `useT2VChat` (the hooks):

```tsx
// Fictional data. Never use real patient data.
<Talk2View
  partnerKey="pk_live_..."
  systemPrompt="You are a medical imaging assistant. Use the provided tools to control the DICOM viewer."
>
  <ChatPanel />
</Talk2View>
```

Best practices:
- **Keep prompts concise** — every token in the system prompt is sent with every request and adds to cost
- **Focus on tools and context** — describe what tools are available and when to use them, rather than general personality traits
- **Be specific about your domain** — mention the application type and expected user intents
- **Avoid conflicting instructions** — the system prompt should complement, not contradict, tool descriptions

---

## Full Integration Example

Here's a complete example integrating Talk2View into a hypothetical drawing app:

```tsx
import React, { useRef, useMemo } from 'react';
import { Talk2View, ChatPanel } from '@talk2view/sdk/ui';
import type { ClientTool } from '@talk2view/sdk';
import { Canvas } from './Canvas';

function App() {
  const canvasRef = useRef<CanvasAPI>(null);

  const tools: ClientTool[] = useMemo(() => [
    {
      name: 'draw_circle',
      description: 'Draw a circle on the canvas',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'number', description: 'X coordinate' },
          y: { type: 'number', description: 'Y coordinate' },
          radius: { type: 'number', description: 'Radius in pixels' },
          color: { type: 'string', description: 'Fill color' },
        },
        required: ['x', 'y', 'radius', 'color'],
      },
      execute: async (args) => {
        canvasRef.current!.drawCircle(
          args.x as number,
          args.y as number,
          args.radius as number,
          args.color as string,
        );
        return JSON.stringify({ success: true });
      },
    },
    {
      name: 'clear_canvas',
      description: 'Clear all drawings from the canvas',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        canvasRef.current!.clear();
        return JSON.stringify({ success: true });
      },
    },
    {
      name: 'get_canvas_info',
      description: 'Get the current canvas dimensions and number of shapes',
      parameters: { type: 'object', properties: {} },
      return_direct: true,
      execute: async () => {
        const info = canvasRef.current!.getInfo();
        return JSON.stringify(info);
      },
    },
  ], []);

  return (
    <Talk2View
      partnerKey="pk_live_..."
      tools={tools}
      systemPrompt="You control a drawing canvas. Use the tools to draw shapes and manage the canvas."
    >
      <div style={{ display: 'flex', height: '100vh' }}>
        <Canvas ref={canvasRef} style={{ flex: 1 }} />
        <div style={{ width: 360 }}>
          <ChatPanel welcome={{ heading: 'What should I draw?' }} />
        </div>
      </div>
    </Talk2View>
  );
}
```

---

## TypeScript

The SDK is written in TypeScript with strict mode. All types are exported:

```typescript
// Core types
import type {
  T2VConfig,
  User,
  ChatEvent,
  ChatMessage,
  ClientTool,
  ClientToolSchema,
  ToolHandler,
  TokenResponse,
  ToolCallInterrupt,
  ChatCompletionChunk,
  RegisterToolsResponse,
  UserSkill,
  RegisterSkillsResponse,
} from '@talk2view/sdk';

// Headless React types
import type {
  T2VProviderProps,
  UseT2VAuthResult,
  UseT2VChatResult,
  UseT2VToolsResult,
  UsePartnerConfigResult,
  UseUserPreferencesResult,
  DisplayMessage,
  ToolStep,
  PendingApproval,
} from '@talk2view/sdk/react';

// UI component types
import type {
  Talk2ViewProps,
  ChatPanelProps,
  ChatWidgetProps,
} from '@talk2view/sdk/ui';

// assistant-ui runtime
import { useTalk2ViewRuntime, useTalk2ViewRuntimeForClient } from '@talk2view/sdk/assistant-ui';
import type {
  UseTalk2ViewRuntimeOptions, // useTalk2ViewRuntime(options)
  Talk2ViewRuntimeOptions,    // useTalk2ViewRuntimeForClient(t2v, options)
} from '@talk2view/sdk/assistant-ui';
```

## Source, issues and contributing

The source is at
[github.com/Talk2View/talk2view-typescript](https://github.com/Talk2View/talk2view-typescript).
Bugs and feature requests go in
[Issues](https://github.com/Talk2View/talk2view-typescript/issues); pull
requests are welcome, and [CONTRIBUTING.md](CONTRIBUTING.md) says how to get
set up and what a reviewer looks for.

Security problems do **not** go in an issue — see
[SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](./LICENSE).

`src/chat/vendor/` contains files copied from
[assistant-ui](https://github.com/assistant-ui/assistant-ui), also MIT; their
licence and a per-file manifest travel with them, in the repository and inside
the published package.
