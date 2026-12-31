import type { MusePlugin as Server } from "./plugin.js";
import { PLUGIN_ID } from "./shared.js";

// Keep the public declaration usable without the optional peer. Only OpenCode
// calls setup; plugin.ts checks each method call against the full SDK.
type HostMethod = (...args: never[]) => unknown;
interface HostContext {
  readonly location: { readonly directory: string };
  readonly options: unknown;
  readonly storage: { get: HostMethod; set: HostMethod };
  readonly event: { subscribe: HostMethod };
  readonly provider: { transform: HostMethod };
  readonly integration?: {
    transform: HostMethod;
    connection: { active: HostMethod; status: HostMethod };
  };
  readonly aisdk: { hook: HostMethod };
  readonly session: { get: HostMethod; hook: HostMethod };
}

export const MusePlugin: {
  readonly id: string;
  setup(context: HostContext): Promise<(() => void | Promise<void>) | void>;
} = {
  id: PLUGIN_ID,
  // OpenCode supplies @opencode/plugin during activation. A standalone
  // import (for example, inspecting the package in Node) needs no SDK.
  async setup(context: Parameters<typeof Server.setup>[0]) {
    const { MusePlugin } = await import("./plugin.js");
    return MusePlugin.setup(context);
  },
};

export default MusePlugin;
