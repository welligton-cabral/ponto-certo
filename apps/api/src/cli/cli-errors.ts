/** Uso inválido da CLI (argumento ausente/inválido): código de saída 2 (D9). */
export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

/** Falha esperada e explicável (ex.: slug duplicado): código de saída 1, mensagem clara. */
export class CliCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliCommandError';
  }
}
