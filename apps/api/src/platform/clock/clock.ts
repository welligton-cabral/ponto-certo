import { Injectable } from '@nestjs/common';

/**
 * Fonte única de "agora" (coding-standards.md: obter a hora só via `Clock` injetável,
 * testável). Testes injetam um relógio fixo (`{ now: () => fixedDate }`).
 */
@Injectable()
export class Clock {
  now(): Date {
    return new Date();
  }
}
