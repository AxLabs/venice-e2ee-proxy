import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service';
import { E2eeService } from '../e2ee/e2ee.service';
import { VeniceHttpService } from '../common/venice/venice-http.service';
import type { DecryptedStreamEvent } from '../e2ee/e2ee.service';
import type {
  AssembledToolCall,
  ChatCompletion,
  ChatCompletionChunk,
} from '../common/interfaces/openai.interface';
import {
  InlineToolCallParser,
  prepareE2eeToolMessages,
  renderToolHistory,
  toToolCallDeltas,
  withEmptyReplyReminder,
  type ToolRecoveryEvent,
} from '../common/utils/e2ee-tools';
import {
  appendToolCallDeltas,
  buildChatCompletion,
  buildContentChunk,
  buildFinalChunk,
  buildRoleChunk,
  buildToolCallsChunk,
  compactToolCalls,
  countIncomingMessageChars,
  countOutgoingE2eeMessageChars,
  generateCompletionId,
  isE2EEModel,
  mergeSystemMessages,
  stripE2eeUnsupportedUpstreamParams,
  toPlainMessages,
  unixSeconds,
  unsupportedContentTypes,
  type PlainMessage,
} from '../common/utils/openai.util';
import type { ChatCompletionRequestDto } from './dto/chat-completion-request.dto';

const CHAT_COMPLETIONS_PATH = '/chat/completions';

/** How often to ask again when a reply that could have called a tool arrives empty. */
const MAX_EMPTY_REPLY_RETRIES = 2;

/** How one decrypted reply ended. */
interface E2eeReplySummary {
  finishReason: string;
  nextToolIndex: number;
  /** The reply had neither visible text nor a tool call. */
  empty: boolean;
}

/**
 * Orchestrates chat completions. Requests for `e2ee-` models are encrypted via
 * `@axlabs/venice-e2ee`, forwarded to Venice with `stream: true`, and the response is
 * decrypted on the fly. All other models are refused, or proxied unencrypted when
 * `E2EE_ONLY` is off.
 */
@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);

  constructor(
    private readonly e2ee: E2eeService,
    private readonly venice: VeniceHttpService,
    private readonly config: AppConfigService,
  ) {}

  isE2EE(model: string): boolean {
    return isE2EEModel(model);
  }

  /**
   * E2EE streaming: synthesize OpenAI SSE chunks from decrypted text deltas
   * and plaintext tool-call deltas. E2EE models always stream upstream.
   *
   * A tool call in a model's own format is removed by Venice, and the reply arrives
   * empty. Nothing has reached the client by then, so the model is asked again.
   */
  async *streamE2EE(dto: ChatCompletionRequestDto): AsyncGenerator<ChatCompletionChunk> {
    this.assertTextOnly(dto);
    const received = countIncomingMessageChars(dto.messages);
    this.logger.debug(
      `E2EE payload received: ${received.messageCount} message(s), ${received.totalChars} char(s) ` +
        `(user/system=${received.encryptableChars}, assistant=${received.assistantChars}` +
        `${received.otherChars > 0 ? `, other=${received.otherChars}` : ''})`,
    );

    const tools = Array.isArray(dto.tools) ? dto.tools : [];
    const history = mergeSystemMessages(renderToolHistory(toPlainMessages(dto.messages)));
    const prepared = prepareE2eeToolMessages(history, tools, dto.tool_choice);
    if (prepared.hidePlaintextTools) {
      this.logger.debug(
        `E2EE tools: ${tools.length} schema(s) encrypted into the prompt; plaintext tools omitted`,
      );
    }

    const id = generateCompletionId();
    const created = unixSeconds();
    let nextToolIndex = 0;
    let messages = prepared.messages;
    for (let retries = 0; ; retries += 1) {
      const events = await this.openE2eeStream(dto, messages, prepared.hidePlaintextTools);
      // Sent only once Venice has accepted the request, so that a refusal keeps its HTTP status.
      if (retries === 0) yield buildRoleChunk({ id, model: dto.model, created });

      const reply = yield* this.relayE2eeReply(events, {
        id,
        model: dto.model,
        created,
        nextToolIndex,
      });
      nextToolIndex = reply.nextToolIndex;

      const lostToolCall = prepared.offersTools && reply.empty && reply.finishReason === 'stop';
      if (!lostToolCall) {
        yield buildFinalChunk({
          id,
          model: dto.model,
          created,
          finishReason: reply.finishReason,
        });
        return;
      }
      if (retries === MAX_EMPTY_REPLY_RETRIES) {
        throw new BadGatewayException(
          `Model "${dto.model}" returned an empty reply ${retries + 1} times. It probably tried to ` +
            'call a tool in its own format, which Venice removes from encrypted replies. ' +
            'Try again, or use another model.',
        );
      }
      this.logger.warn(`Empty reply from "${dto.model}" to a request with tools; asking again`);
      messages = withEmptyReplyReminder(prepared.messages);
    }
  }

  /** Encrypts and sends one request. Resolves once Venice has accepted it. */
  private async openE2eeStream(
    dto: ChatCompletionRequestDto,
    messages: PlainMessage[],
    hidePlaintextTools: boolean,
  ): Promise<AsyncGenerator<DecryptedStreamEvent>> {
    this.logger.debug(`E2EE stream: establishing session for "${dto.model}"`);
    const session = await this.e2ee.createSession(dto.model);
    const { encryptedMessages, headers, veniceParameters } = await this.e2ee.encrypt(
      messages,
      session,
    );

    const body = this.toUpstreamBody(dto, {
      messages: encryptedMessages,
      stream: true,
      venice_parameters: { ...(dto.venice_parameters ?? {}), ...veniceParameters },
    });
    if (hidePlaintextTools) {
      delete body.tools;
      delete body.tool_choice;
    }
    const stripped = stripE2eeUnsupportedUpstreamParams(body);
    if (stripped.length > 0) {
      this.logger.debug(
        `E2EE upstream: omitted unsupported parameters for Venice: ${stripped.join(', ')}`,
      );
    }

    const sent = countOutgoingE2eeMessageChars(encryptedMessages);
    this.logger.debug(
      `E2EE payload upstream: ${sent.messageCount} message(s), ${sent.totalChars} char(s) in content ` +
        `(encrypted hex=${sent.encryptedChars}, plaintext=${sent.plaintextChars}), ` +
        `JSON body=${Buffer.byteLength(JSON.stringify(body), 'utf8')} byte(s), ` +
        `TEE headers=[${Object.keys(headers).join(', ')}]`,
    );

    const response = await this.venice.postJson(CHAT_COMPLETIONS_PATH, body, headers);
    if (!response.ok) {
      await this.venice.throwUpstreamError(response, 'e2ee chat completion');
    }
    if (!response.body) {
      throw new InternalServerErrorException('Venice returned an empty E2EE response body.');
    }
    return this.e2ee.decryptStream(response.body, session);
  }

  /** Yields the chunks of one decrypted reply, and returns how it ended. */
  private async *relayE2eeReply(
    events: AsyncGenerator<DecryptedStreamEvent>,
    target: { id: string; model: string; created: number; nextToolIndex: number },
  ): AsyncGenerator<ChatCompletionChunk, E2eeReplySummary> {
    const { id, model, created } = target;
    const parser = new InlineToolCallParser();
    let nextToolIndex = target.nextToolIndex;
    let finishReason = 'stop';
    let decryptedChunks = 0;
    let decryptedChars = 0;
    let toolCallDeltas = 0;
    let recoveredToolCalls = 0;
    let hasText = false;

    for await (const event of events) {
      switch (event.kind) {
        case 'content':
          if (event.content.length > 0) {
            decryptedChunks += 1;
            decryptedChars += event.content.length;
            hasText ||= event.content.trim().length > 0;
            for (const recovered of parser.push(event.content)) {
              const emitted = this.emitRecovered(recovered, { id, model, created, nextToolIndex });
              nextToolIndex = emitted.nextToolIndex;
              recoveredToolCalls += emitted.toolCallDeltas;
              yield emitted.chunk;
            }
          }
          break;
        case 'tool_calls':
          for (const delta of event.tool_calls) {
            if (typeof delta.index === 'number' && delta.index >= nextToolIndex) {
              nextToolIndex = delta.index + 1;
            }
          }
          toolCallDeltas += event.tool_calls.length;
          yield buildToolCallsChunk({ id, model, created, toolCalls: event.tool_calls });
          break;
        case 'finish':
          finishReason = event.finish_reason;
          break;
        default: {
          const unexpected: never = event;
          throw new Error(`Unhandled E2EE stream event: ${JSON.stringify(unexpected)}`);
        }
      }
    }
    for (const recovered of parser.finish()) {
      const emitted = this.emitRecovered(recovered, { id, model, created, nextToolIndex });
      nextToolIndex = emitted.nextToolIndex;
      recoveredToolCalls += emitted.toolCallDeltas;
      yield emitted.chunk;
    }
    if (recoveredToolCalls > 0 && finishReason === 'stop') finishReason = 'tool_calls';
    this.logger.debug(
      `E2EE stream: decrypted ${decryptedChunks} chunk(s), ${decryptedChars} char(s), ` +
        `${toolCallDeltas + recoveredToolCalls} tool-call delta(s)` +
        (recoveredToolCalls > 0 ? ` (${recoveredToolCalls} recovered from content)` : '') +
        `, finish_reason=${finishReason} (id=${id})`,
    );
    return { finishReason, nextToolIndex, empty: !hasText && toolCallDeltas === 0 };
  }

  /**
   * E2EE non-streaming: Venice requires streaming for E2EE, so we stream + decrypt
   * upstream, buffer text and tool-call deltas, and return one completion object.
   */
  async completeE2EE(dto: ChatCompletionRequestDto): Promise<ChatCompletion> {
    this.logger.debug(`E2EE non-streaming: buffering decrypted stream for "${dto.model}"`);
    let content = '';
    let id = '';
    let finishReason = 'stop';
    const toolCalls: AssembledToolCall[] = [];

    for await (const chunk of this.streamE2EE(dto)) {
      id = chunk.id;
      const choice = chunk.choices[0];
      if (choice?.delta?.content) content += choice.delta.content;
      if (choice?.delta?.tool_calls) appendToolCallDeltas(toolCalls, choice.delta.tool_calls);
      if (choice?.finish_reason) finishReason = choice.finish_reason;
    }

    const assembled = compactToolCalls(toolCalls);
    this.logger.debug(
      `E2EE non-streaming: assembled ${content.length} char(s), ${assembled.length} tool call(s) (id=${id})`,
    );
    return buildChatCompletion({
      id: id || generateCompletionId(),
      model: dto.model,
      content,
      finishReason,
      toolCalls: assembled,
    });
  }

  /** Non-E2EE non-streaming proxy: forward the request and return the JSON body. */
  async proxyCompletion(dto: ChatCompletionRequestDto): Promise<unknown> {
    this.assertUnencryptedAllowed(dto.model);
    this.logger.debug(`Proxying non-streaming completion for "${dto.model}"`);
    const body = this.toUpstreamBody(dto, { stream: false });
    const response = await this.venice.postJson(CHAT_COMPLETIONS_PATH, body);
    if (!response.ok) {
      await this.venice.throwUpstreamError(response, 'chat completion');
    }
    return response.json();
  }

  /**
   * Non-E2EE streaming proxy: returns the upstream `fetch` Response so the
   * controller can pipe the SSE bytes through unchanged.
   */
  async proxyStream(dto: ChatCompletionRequestDto): Promise<Response> {
    this.assertUnencryptedAllowed(dto.model);
    this.logger.debug(`Proxying streaming completion for "${dto.model}"`);
    const body = this.toUpstreamBody(dto, { stream: true });
    const response = await this.venice.postJson(CHAT_COMPLETIONS_PATH, body);
    if (!response.ok) {
      await this.venice.throwUpstreamError(response, 'chat completion stream');
    }
    if (!response.body) {
      throw new InternalServerErrorException('Venice returned an empty response body.');
    }
    return response;
  }

  private assertTextOnly(dto: ChatCompletionRequestDto): void {
    const types = unsupportedContentTypes(dto.messages);
    if (types.length === 0) return;
    throw new BadRequestException(
      `Encrypted models only accept text, but the messages contain: ${types.join(', ')}. ` +
        'Nothing was sent. Remove that content, including from earlier messages, and try again.',
    );
  }

  /**
   * Some clients send prompts to a second model on their own, for example to write a
   * chat title. Refusing it is the only way to keep that text from leaving unencrypted.
   */
  private assertUnencryptedAllowed(model: string): void {
    if (!this.config.e2eeOnly) return;
    throw new ForbiddenException(
      `Model "${model}" is not end-to-end encrypted, so the request was not sent. ` +
        'Use a model that starts with "e2ee-", or start the proxy with --no-e2ee-only ' +
        '(E2EE_ONLY=false) to allow unencrypted models.',
    );
  }

  /** Maps one recovered stream piece onto an OpenAI chunk. */
  private emitRecovered(
    event: ToolRecoveryEvent,
    params: { id: string; model: string; created: number; nextToolIndex: number },
  ): { chunk: ChatCompletionChunk; nextToolIndex: number; toolCallDeltas: number } {
    switch (event.kind) {
      case 'content':
        return {
          chunk: buildContentChunk({
            id: params.id,
            model: params.model,
            created: params.created,
            content: event.content,
          }),
          nextToolIndex: params.nextToolIndex,
          toolCallDeltas: 0,
        };
      case 'tool_calls': {
        const toolCalls = toToolCallDeltas(event.toolCalls, params.nextToolIndex);
        return {
          chunk: buildToolCallsChunk({
            id: params.id,
            model: params.model,
            created: params.created,
            toolCalls,
          }),
          nextToolIndex: params.nextToolIndex + toolCalls.length,
          toolCallDeltas: toolCalls.length,
        };
      }
      default: {
        const unexpected: never = event;
        throw new Error(`Unhandled recovered stream event: ${JSON.stringify(unexpected)}`);
      }
    }
  }

  /**
   * Merges the incoming request with proxy-specific overrides, forwarding any
   * additional provider parameters untouched.
   */
  private toUpstreamBody(
    dto: ChatCompletionRequestDto,
    overrides: Record<string, unknown>,
  ): Record<string, unknown> {
    return { ...dto, ...overrides };
  }
}
