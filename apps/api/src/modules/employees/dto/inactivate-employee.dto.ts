/**
 * Corpo de `POST /v1/employees/{id}/inactivate` (ADR-013, C5): **vazio**. Qualquer propriedade
 * ⇒ 422 (`forbidNonWhitelisted`), o que deixa compatível acrescentar campos opcionais depois.
 * Sem corpo, não se exige `Content-Type`. Inativar **não** é desligar (OQ-53).
 */
export class InactivateEmployeeDto {}
