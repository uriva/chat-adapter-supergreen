import { ValidationError } from "@chat-adapter/shared";
import { SupergreenAdapter } from "./adapter";
import type { SupergreenAdapterConfig } from "./types";

/**
 * Create a Supergreen adapter for Chat SDK with environment variable fallbacks:
 * - `SUPERGREEN_TOKEN` -> `token` (required unless passed in config)
 * - `SUPERGREEN_PHONE_NUMBER` -> `fromNumber` (optional; needed for proactive `openDM()` / `getGroups()`)
 * - `SUPERGREEN_BASE_URL` -> `baseUrl` (defaults to `https://api.supergreen.cc`)
 * - `SUPERGREEN_BOT_USERNAME` -> `userName` (defaults to `"supergreen-bot"`)
 */
export function createSupergreenAdapter(
  config?: Partial<SupergreenAdapterConfig>,
): SupergreenAdapter {
  const token = config?.token ?? process.env.SUPERGREEN_TOKEN;
  if (!token) {
    throw new ValidationError(
      config?.adapterName ?? "supergreen",
      "Supergreen token is required. Pass `token` in config or set SUPERGREEN_TOKEN.",
    );
  }

  const fromNumber = config?.fromNumber ?? process.env.SUPERGREEN_PHONE_NUMBER;
  const baseUrl = config?.baseUrl ?? process.env.SUPERGREEN_BASE_URL;
  const userName = config?.userName ?? process.env.SUPERGREEN_BOT_USERNAME;

  return new SupergreenAdapter({
    ...config,
    token,
    ...(fromNumber ? { fromNumber } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(userName ? { userName } : {}),
  });
}
