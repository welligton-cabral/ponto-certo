/** Destino de escrita (stdout/stderr do processo ou um buffer nos testes). */
export interface OutputStream {
  write(chunk: string): unknown;
}

/**
 * Única saída para pessoa da CLI (ADR-002 Adendo A, D9): segredo, link e chave só passam
 * por aqui, uma vez, no stdout — nunca pelo logger (pino). Erros vão para o stderr.
 */
export class CliOutput {
  constructor(
    private readonly stdout: OutputStream,
    private readonly stderr: OutputStream,
  ) {}

  line(text = ''): void {
    this.stdout.write(`${text}\n`);
  }

  field(label: string, value: string): void {
    this.stdout.write(`  ${label}: ${value}\n`);
  }

  error(text: string): void {
    this.stderr.write(`${text}\n`);
  }

  /**
   * Log técnico da CLI (ex.: `tenant_settings.rate_limit_updated`, Story 1.5): uma linha JSON
   * no stderr, fora da saída do comando (stdout). Só ids e valores de configuração; nunca
   * segredo nem dado pessoal.
   */
  event(record: Readonly<{ event: string } & Record<string, unknown>>): void {
    this.stderr.write(`${JSON.stringify({ level: 'info', ...record })}\n`);
  }
}
