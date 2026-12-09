import {
  GeminiAdapter,
  type GeminiAdapterConfig,
  type ProviderRequest,
  type ProviderRequestOptions,
  type ProviderResponse,
  type StreamCallbacks,
} from '@animalabs/membrane';

const SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';

/**
 * Wraps membrane's GeminiAdapter with three fixes needed for Gemini 3/4 tool
 * calling in Connectome:
 *  1. Gemini returns finishReason "STOP" for functionCall turns; normalize
 *     stopReason to "tool_use" whenever tool_use blocks are present.
 *  2. Populate `name` on tool_result blocks from their matching tool_use id so
 *     Gemini's functionResponse.name matches the original functionCall.name.
 *  3. Attach Google's skip_thought_signature_validator sentinel to historical
 *     functionCall parts that lack a persisted thoughtSignature (required by
 *     Gemini 3/4 models).
 */
export class HostGeminiAdapter extends GeminiAdapter {
  constructor(config?: GeminiAdapterConfig) {
    super(config);
    const protoBuild = (GeminiAdapter.prototype as unknown as {
      buildRequest: (req: ProviderRequest) => { contents?: Array<{ parts?: Array<Record<string, unknown>> }> };
    }).buildRequest;
    (this as unknown as { buildRequest: (req: ProviderRequest) => unknown }).buildRequest = (request: ProviderRequest) => {
      const built = protoBuild.call(this, this.prepareRequest(request));
      if (Array.isArray(built?.contents)) {
        for (const item of built.contents) {
          if (!Array.isArray(item?.parts)) continue;
          for (const part of item.parts) {
            if (part?.functionCall && !part.thoughtSignature) {
              part.thoughtSignature = SKIP_THOUGHT_SIGNATURE;
            }
          }
        }
      }
      return built;
    };
  }

  private prepareRequest(request: ProviderRequest): ProviderRequest {
    const rawMessages = request.messages as Array<{ role?: string; content?: unknown }>;
    const idToName = new Map<string, string>();
    for (const msg of rawMessages) {
      if (!msg || !Array.isArray(msg.content)) continue;
      for (const block of msg.content as Array<Record<string, unknown>>) {
        if (block?.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
          idToName.set(block.id, block.name);
        }
      }
    }
    if (idToName.size === 0) return request;
    let changed = false;
    const messages = rawMessages.map((msg) => {
      if (!msg || !Array.isArray(msg.content)) return msg;
      let msgChanged = false;
      const content = (msg.content as Array<Record<string, unknown>>).map((block) => {
        if (block?.type === 'tool_result' && !block.name && typeof block.tool_use_id === 'string') {
          const resolved = idToName.get(block.tool_use_id);
          if (resolved) {
            msgChanged = true;
            return { ...block, name: resolved };
          }
        }
        return block;
      });
      if (!msgChanged) return msg;
      changed = true;
      return { ...msg, content };
    });
    return changed ? { ...request, messages: messages as ProviderRequest['messages'] } : request;
  }

  private normalizeResponse(response: ProviderResponse): ProviderResponse {
    const hasToolUse = Array.isArray(response.content)
      && response.content.some((b) => (b as { type?: string }).type === 'tool_use');
    if (hasToolUse && response.stopReason === 'end_turn') {
      return { ...response, stopReason: 'tool_use' };
    }
    return response;
  }

  override async complete(request: ProviderRequest, options?: ProviderRequestOptions): Promise<ProviderResponse> {
    const res = await super.complete(this.prepareRequest(request), options);
    return this.normalizeResponse(res);
  }

  override async stream(
    request: ProviderRequest,
    callbacks: StreamCallbacks,
    options?: ProviderRequestOptions,
  ): Promise<ProviderResponse> {
    const res = await super.stream(this.prepareRequest(request), callbacks, options);
    return this.normalizeResponse(res);
  }
}
