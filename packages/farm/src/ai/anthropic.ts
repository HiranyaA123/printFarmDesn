// Anthropic provider for the AI check. Structured outputs guarantee the JSON shape
// (forced tool calls are rejected by several current models, so the spec's
// "report_check" tool becomes an output format with the same fields).
// The STL is never sent; only numbers, rule results and PNG previews.
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import type { AiResult, RulesConfig } from '@print-farm/shared';
import type { AiInput, AiProvider } from './ai.ts';
import { aiSystemPrompt, aiUserText } from './prompt.ts';

// The output format the model must follow. Length limits are enforced after
// parsing (runAiCheck), since structured outputs support only part of JSON Schema.
const reportCheck = z.object({
  verdict: z.enum(['ok', 'flag']),
  flags: z.array(
    z.object({
      type: z.enum(['printability', 'fragile', 'orientation', 'not_coursework', 'other']),
      detail: z.string(),
    })
  ),
  studentMessage: z.string(),
  demoNote: z.string(),
});

export class AnthropicProvider implements AiProvider {
  readonly name = 'anthropic';
  readonly #client: Anthropic;
  readonly #model: string;
  readonly #rules: RulesConfig;

  constructor(opts: {
    apiKey: string;
    model: string;
    timeoutSeconds: number;
    maxRetries: number;
    rules: RulesConfig;
    /** Tests only: replace the network. */
    fetch?: typeof fetch;
  }) {
    this.#client = new Anthropic({
      apiKey: opts.apiKey,
      timeout: opts.timeoutSeconds * 1000,
      maxRetries: opts.maxRetries,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
    this.#model = opts.model;
    this.#rules = opts.rules;
  }

  async check(input: AiInput): Promise<AiResult> {
    const images: Anthropic.ImageBlockParam[] = [input.slicerThumbnail, ...input.views]
      .filter((b): b is Uint8Array => !!b)
      .slice(0, 5)
      .map((png) => ({
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: Buffer.from(png).toString('base64'),
        },
      }));
    const response = await this.#client.messages.parse({
      model: this.#model,
      max_tokens: 2000,
      output_config: { effort: 'low', format: zodOutputFormat(reportCheck) },
      system: aiSystemPrompt(this.#rules),
      messages: [{ role: 'user', content: [...images, { type: 'text', text: aiUserText(input) }] }],
    });
    if (response.stop_reason === 'refusal')
      throw new Error('The model declined to review this part.');
    if (response.stop_reason === 'max_tokens')
      throw new Error('The model ran out of output tokens.');
    if (!response.parsed_output) throw new Error('No structured result.');
    return response.parsed_output;
  }
}
