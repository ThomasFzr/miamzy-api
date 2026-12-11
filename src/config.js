// Bloc 2, étape 9 : aucun secret dans le code. Tout vient des variables d'environnement,
// chargées depuis le fichier .env (ignoré par Git) par `node --env-file-if-exists=.env`.
// Un fichier d'exemple sans valeurs est fourni : .env.example.

export const MIN_SECRET_LENGTH = 32;

export class ConfigError extends Error {}

export function loadConfig(env = process.env) {
  const secret = env.JWT_SECRET ?? '';
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new ConfigError(
      `JWT_SECRET absent ou trop court (${secret.length} caractères, ${MIN_SECRET_LENGTH} minimum). ` +
      'Lancez `npm run init-env` pour générer un fichier .env avec une clé aléatoire.'
    );
  }
  return {
    jwtSecret: secret,
    // 15 minutes au plus pour un jeton utilisateur (configurable pour tester l'expiration).
    tokenTtlSeconds: Number(env.TOKEN_TTL_SECONDS ?? 900),
    partnerTokenTtlSeconds: Number(env.PARTNER_TOKEN_TTL_SECONDS ?? 30 * 24 * 3600),
    loginMaxFailures: Number(env.LOGIN_MAX_FAILURES ?? 5),
    loginLockSeconds: Number(env.LOGIN_LOCK_SECONDS ?? 15 * 60),
    loginIpMaxFailures: Number(env.LOGIN_IP_MAX_FAILURES ?? 20),
  };
}
