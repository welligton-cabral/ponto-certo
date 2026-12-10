/** Identificação exibida pelo esqueleto do app (OQ-16; sem funcionalidade no M1). */
export const APP_NAME = 'Ponto Certo';

export const formatScreenTitle = (screen: string): string =>
  screen.trim() ? `${APP_NAME} · ${screen.trim()}` : APP_NAME;
