import {
  AdapterError,
  AdapterRateLimitError,
  AuthenticationError,
  NetworkError,
  parseRetryAfter,
  ResourceNotFoundError,
  ValidationError,
} from "@chat-adapter/shared";
import {
  resolveCredential,
  type CredentialValue,
  type SupergreenGroupDetails,
  type SupergreenGroupMember,
  type SupergreenGroupSummary,
  type SupergreenHistoryMessage,
} from "./types";

export const DEFAULT_SUPERGREEN_BASE_URL = "https://api.supergreen.cc";

export interface SupergreenClientOptions {
  adapterName: string;
  token: CredentialValue;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
}

const isAuthError = (status: number, message: string): boolean =>
  status === 401 ||
  status === 403 ||
  /invalid token|unauthorized|forbidden|authentication/i.test(message);

const isNotFoundError = (status: number, message: string): boolean =>
  status === 404 || /not found/i.test(message);

/**
 * Lightweight HTTP client for Supergreen's REST API (`https://api.supergreen.cc`).
 * Resolves the configured token on every request so rotating credentials work without restarts.
 */
export class SupergreenApiClient {
  private readonly adapterName: string;
  private readonly token: CredentialValue;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: SupergreenClientOptions) {
    this.adapterName = options.adapterName;
    this.token = options.token;
    this.baseUrl = (options.baseUrl ?? DEFAULT_SUPERGREEN_BASE_URL).replace(
      /\/+$/,
      "",
    );
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  /** Resolve the current secret token (never cached). */
  async getToken(): Promise<string> {
    const resolved = await resolveCredential(this.token);
    if (!resolved) {
      throw new AuthenticationError(
        this.adapterName,
        "Supergreen token resolved to an empty string",
      );
    }
    return resolved;
  }

  /** Perform a POST request against `POST ${baseUrl}/${endpoint}` with token authentication. */
  async call<TResponse extends object>(
    endpoint: string,
    payload: Record<string, unknown>,
  ): Promise<TResponse> {
    const token = await this.getToken();
    const url = `${this.baseUrl}/${endpoint.replace(/^\/+/, "")}`;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ...payload, token }),
      });
    } catch (error) {
      throw new NetworkError(
        this.adapterName,
        `Supergreen ${endpoint} request failed: ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error ? error : undefined,
      );
    }

    const rawText = await response.text();
    let data: Record<string, unknown> = {};
    if (rawText) {
      try {
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        if (!response.ok) {
          this.throwHttpError(endpoint, response.status, rawText.slice(0, 300), response.headers);
        }
        throw new NetworkError(
          this.adapterName,
          `Supergreen ${endpoint} returned invalid JSON`,
        );
      }
    }

    if (!response.ok) {
      const message =
        typeof data.error === "string"
          ? data.error
          : rawText.slice(0, 300) || `HTTP ${response.status}`;
      this.throwHttpError(endpoint, response.status, message, response.headers);
    }

    if (data.success === false) {
      const errorMessage =
        typeof data.error === "string"
          ? data.error
          : `Supergreen ${endpoint} failed`;
      this.throwApiError(endpoint, errorMessage);
    }

    return data as TResponse;
  }

  private throwHttpError(
    endpoint: string,
    status: number,
    message: string,
    headers: Headers,
  ): never {
    if (status === 429) {
      throw new AdapterRateLimitError(
        this.adapterName,
        parseRetryAfter(headers.get("retry-after")),
      );
    }
    if (isAuthError(status, message)) {
      throw new AuthenticationError(
        this.adapterName,
        `Supergreen ${endpoint} failed (${status}): ${message}`,
      );
    }
    if (isNotFoundError(status, message)) {
      throw new ResourceNotFoundError(this.adapterName, "resource", message);
    }
    if (status === 400) {
      throw new ValidationError(
        this.adapterName,
        `Supergreen ${endpoint} validation error: ${message}`,
      );
    }
    throw new NetworkError(
      this.adapterName,
      `Supergreen ${endpoint} failed (${status}): ${message}`,
    );
  }

  private throwApiError(endpoint: string, message: string): never {
    if (isAuthError(200, message)) {
      throw new AuthenticationError(
        this.adapterName,
        `Supergreen ${endpoint}: ${message}`,
      );
    }
    if (isNotFoundError(200, message)) {
      throw new ResourceNotFoundError(this.adapterName, "resource", message);
    }
    if (/rate limit|too many requests|daily cap/i.test(message)) {
      throw new AdapterRateLimitError(this.adapterName);
    }
    throw new AdapterError(
      `Supergreen ${endpoint}: ${message}`,
      this.adapterName,
    );
  }

  sendMessage(params: {
    fromNumber: string;
    toNumber: string;
    message: string;
    linkPreview: boolean;
    quotedMessageId?: string;
  }): Promise<{ messageId: string }> {
    return this.call<{ messageId: string }>("sendMessage", params);
  }

  sendMedia(params: {
    fromNumber: string;
    toNumber: string;
    type: "image" | "video" | "document" | "audio";
    base64?: string;
    url?: string;
    mimeType?: string;
    filename?: string;
    caption?: string;
  }): Promise<{ messageId: string }> {
    return this.call<{ messageId: string }>("sendMedia", params);
  }

  editMessage(params: {
    fromNumber: string;
    messageId: string;
    newText: string;
  }): Promise<{ success?: boolean }> {
    return this.call<{ success?: boolean }>("editMessage", params);
  }

  deleteMessage(params: {
    fromNumber: string;
    chatId: string;
    messageId: string;
  }): Promise<{ success?: boolean }> {
    return this.call<{ success?: boolean }>("deleteMessage", params);
  }

  sendReaction(params: {
    fromNumber: string;
    messageId: string;
    reaction: string;
  }): Promise<{ success?: boolean }> {
    return this.call<{ success?: boolean }>("sendReaction", params);
  }

  sendTypingIndication(params: {
    fromNumber: string;
    chatId: string;
    durationMs?: number;
  }): Promise<{ success?: boolean }> {
    return this.call<{ success?: boolean }>("sendTypingIndication", params);
  }

  stopTypingIndication(params: {
    fromNumber: string;
    chatId: string;
  }): Promise<{ success?: boolean }> {
    return this.call<{ success?: boolean }>("stopTypingIndication", params);
  }

  getMessages(params: {
    fromNumber: string;
    chatId: string;
    count?: number;
    id?: string;
    fromMe?: boolean;
    direction?: "before" | "after";
  }): Promise<{ messages: SupergreenHistoryMessage[] }> {
    return this.call<{ messages: SupergreenHistoryMessage[] }>(
      "getMessages",
      params,
    );
  }

  sendPoll(params: {
    fromNumber: string;
    toNumber: string;
    name: string;
    choices: string[];
    selectableCount?: number;
  }): Promise<{ messageId: string }> {
    return this.call<{ messageId: string }>("sendPoll", params);
  }

  sendContact(params: {
    fromNumber: string;
    toNumber: string;
    contactId: string;
    name: string;
  }): Promise<{ messageId: string }> {
    return this.call<{ messageId: string }>("sendContact", params);
  }

  getGroups(params: {
    fromNumber: string;
    useCache?: boolean;
  }): Promise<{ groups: SupergreenGroupSummary[] }> {
    return this.call<{ groups: SupergreenGroupSummary[] }>("getGroups", params);
  }

  getWhatsappGroupDetails(params: {
    fromNumber: string;
    groupId: string;
  }): Promise<SupergreenGroupDetails> {
    return this.call<SupergreenGroupDetails>("getWhatsappGroupDetails", params);
  }

  getGroupMembers(params: {
    fromNumber: string;
    groupId: string;
  }): Promise<{ members: SupergreenGroupMember[] }> {
    return this.call<{ members: SupergreenGroupMember[] }>(
      "getGroupMembers",
      params,
    );
  }

  checkWhatsappNumber(params: {
    fromNumber: string;
    targetNumber: string;
  }): Promise<{ exists: boolean; jid?: string }> {
    return this.call<{ exists: boolean; jid?: string }>(
      "checkWhatsappNumber",
      params,
    );
  }

  sendTelegramMessage(params: {
    phoneNumber: string;
    chatId: string;
    text: string;
  }): Promise<{ messageId: string }> {
    return this.call<{ messageId: string }>("sendTelegramMessage", params);
  }

  getTelegramGroups(params: {
    phoneNumber: string;
  }): Promise<{ groups: SupergreenGroupSummary[] }> {
    return this.call<{ groups: SupergreenGroupSummary[] }>(
      "getTelegramGroups",
      params,
    );
  }
}
