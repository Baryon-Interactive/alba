export const NO_PERSON: string;
export interface AcpTranslator {
  conversationId: string;
  readonly response: string;
  readonly usage: Record<string, number> | undefined;
  readonly prompts: number;
  readonly questions: unknown[];
  clearQuestions(): void;
  init(model: string | undefined, cwd: string, extra?: Record<string, unknown>): Record<string, unknown>[];
  userInput(source: string): Record<string, unknown>[];
  update(raw: unknown): Record<string, unknown>[];
  promptDone(usage: unknown, stopReason?: string): Record<string, unknown>[];
  result(status: 'SUCCESS' | 'ERROR', error?: string): Record<string, unknown>[];
}
export function createAcpTranslator(options?: { now?: () => number; conversationId?: string }): AcpTranslator;
export function acpUsage(raw: unknown): Record<string, number> | undefined;
export function permissionChoice(options: unknown): { optionId?: string; kind?: string } | undefined;
export function runAgyAcp(spec: Record<string, unknown>): Promise<number>;
