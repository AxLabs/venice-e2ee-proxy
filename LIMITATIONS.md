# Limitations

What the proxy does not protect, and what does not work yet. For the reasons behind the security points, see [ARCHITECTURE.md](./ARCHITECTURE.md).

## Privacy

### Only `e2ee-` models are encrypted

The proxy refuses any other model with a `403`, and sends nothing to Venice. With `--no-e2ee-only` (`E2EE_ONLY=false`) it accepts them, and those requests go to Venice **unencrypted**.

This matters because many clients use a second, smaller model for background work such as chat titles, summaries or autocomplete. Those requests contain your text too.

**OpenCode does this.** When its provider id is `venice`, it recognizes the name and picks a small Venice model by itself. In our test it sent the title request, which includes your prompt, to `gemini-3-8-flash`, while the chat itself used an `e2ee-` model. By default the proxy now refuses that request, so the chat works but gets no title. With a provider id OpenCode does not know, such as `venice-e2ee`, it uses the `e2ee-` model for titles as well:

```json
{
  "provider": {
    "venice-e2ee": {
      "npm": "@ai-sdk/openai-compatible",
      "options": { "baseURL": "http://localhost:4337/v1", "apiKey": "unused" },
      "models": { "e2ee-qwen3-6-35b-a3b": {} }
    }
  }
}
```

If you use `--no-e2ee-only`, set every model in your client to an `e2ee-` one, including those for titles, summaries and autocomplete. To check, run the proxy with `--log-level debug` and look for `Proxying ... completion for "<model>"`. Each of those lines is an unencrypted request.

### What Venice can still see in an encrypted request

- The model, the number, roles and sizes of the messages, and when you send them.
- Message `name` fields.
- Every request setting other than `messages`, `tools` and `tool_choice`. This includes `stop`, `user`, `metadata` and the old `functions` field, so do not put private text there.

Tool definitions, tool calls and tool results are encrypted as part of the messages.

### The proxy itself

- It sees your text unencrypted, so run it on a machine you trust.
- Clients do not need a key. By default only programs on the same machine can connect. With `--host 0.0.0.0`, anyone who can reach the proxy can use your Venice credit.
- It accepts requests from any website open in a browser on that machine.

## Trust

- **Replies are not signed.** They are encrypted to you, but nothing proves the enclave wrote them. Venice, or anyone able to change the traffic, could forge, drop or reorder parts of a reply. Fixing this needs a change by Venice.
- **Unencrypted tool calls in a reply are accepted.** Unencrypted text is rejected, but `tool_calls` are passed to the client unchecked ([#6](https://github.com/AxLabs/venice-e2ee-proxy/issues/6)). Keep approval prompts on for tools that can do damage.
- **The GPU check is Venice's own.** The proxy requires Venice to report that it passed, but does not verify it with NVIDIA ([#4](https://github.com/AxLabs/venice-e2ee-proxy/issues/4)).
- **The code inside the enclave is not checked.** Venice does not publish the expected measurements, so the proxy can prove it is a genuine Intel TDX enclave, but not which software runs in it.

## Tool calling

Venice ignores tool definitions on encrypted requests. The proxy describes the tools in the encrypted prompt instead, and turns the model's text back into tool calls. This depends on the model following instructions, so it is less reliable than native tool calling. Work on this is tracked in [#10](https://github.com/AxLabs/venice-e2ee-proxy/issues/10).

| Model | Correct replies in our tests |
| ----- | ---------------------------- |
| Kimi K3.1 Pro | 24 of 24 |
| GLM 5.3 Flash | 24 of 24 |
| Qwen 3.8 27B | 24 of 24 |
| Qwen 3.6 35B | 24 of 24 |
| Qwen3-VL 30B | 24 of 24 |
| Gemma 4 26B | 24 of 24 |
| DeepSeek V4.1 Flash | 24 of 24, with 6 repeated requests |
| DeepSeek V4.1 Flash (abliterated) | 24 of 24, with 9 repeated requests |
| GLM 5.3 | 23 of 24 |
| Qwen 2.5 7B | 19 of 24 |

Tested in December 2026 through the proxy, with six tasks run four times each, including parallel calls, code edits and calls that use an earlier result. The samples are small and the tasks simple, so read them as a rough guide.

- **Some requests are sent more than once.** A model may use its own tool format, which Venice's servers remove, and the reply arrives empty. The proxy then asks again, up to twice. This takes longer and uses more credit, mostly with DeepSeek. If the third reply is empty too, you get an error.
- **A lost call can go unnoticed** if the model wrote other text before it. You then see only that text.
- `tool_choice: "required"`, or naming a tool, is only an instruction to the model. It is not enforced.
- Arguments are not checked against the tool's schema.
- A tool call reaches the client once it is complete, not piece by piece.

## Requests and replies on `e2ee-` models

- **Only text is supported.** A request with images, audio or files is refused with a `400`, also when they are in an earlier message.
- **Several `system` or `developer` messages are joined into one** at the start of the conversation, because Venice rejects more than one. An instruction from the middle of a conversation loses its position.
- **`response_format` is removed**, because Venice rejects it. Ask for JSON in the prompt instead.
- **Token usage, `logprobs` and separate reasoning text are not returned**, and `n` above 1 still gives one choice.

## Several models at once

The proxy keeps one encrypted session at a time. Until this is fixed in the library ([venice-e2ee#4](https://github.com/AxLabs/venice-e2ee/issues/4)):

- Using a second `e2ee-` model while another is still replying breaks the first reply with an error.
- Two `e2ee-` models started at the same moment can get each other's session, and one of the requests fails.
- A reply still running when its session expires (`SESSION_TTL_MS`, 30 minutes by default) breaks if another request starts a new session.

Until then, run one proxy per model, each on its own port. Trying the request again also works.

## License

The proxy is Apache-2.0, but it depends on a GPL-3.0 library. This matters if you distribute it, not if you only run it. See [NOTICE.md](./NOTICE.md).
