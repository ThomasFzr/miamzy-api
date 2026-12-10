// Étape 2 : UN SEUL format d'erreur pour toute l'API.
//   { "error": { "code": "ORDER_NOT_FOUND", "message": "…", "details": [...]? } }
// `code` est stable et documenté (pour le code client), `message` dit ce qui s'est passé
// et quoi faire (pour l'humain), `details` liste les champs à corriger.

export class ApiError extends Error {
  constructor(status, code, message, { details, headers } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

export function errorBody(code, message, details) {
  return { error: { code, message, ...(details ? { details } : {}) } };
}

export function sendError(res, status, code, message, { details, headers } = {}) {
  if (headers) res.set(headers);
  return res.status(status).json(errorBody(code, message, details));
}

const LABELS = { Order: 'Aucune commande', Restaurant: 'Aucun restaurant', User: 'Aucun utilisateur' };
export const notFound = (what, id) =>
  new ApiError(404, `${what.toUpperCase()}_NOT_FOUND`, `${LABELS[what] ?? 'Aucune ressource'} avec l'id ${id}.`);

export const validation = (details) =>
  new ApiError(422, 'VALIDATION_FAILED', 'La requête contient des champs invalides. Corrigez les champs listés dans details.', { details });

// Dernier middleware Express : convertit toute erreur en réponse au format unique.
export function errorHandler(err, req, res, _next) {
  if (err instanceof ApiError) {
    return sendError(res, err.status, err.code, err.message, err);
  }
  // JSON illisible : faute du client => 400, jamais 500.
  if (err.type === 'entity.parse.failed') {
    return sendError(res, 400, 'INVALID_JSON', 'Le corps de la requête n\'est pas un JSON valide. Vérifiez la syntaxe (guillemets, virgules, accolades).');
  }
  if (err.type === 'entity.too.large') {
    return sendError(res, 413, 'PAYLOAD_TOO_LARGE', 'Le corps de la requête dépasse 100 ko.');
  }
  console.error(err);
  return sendError(res, 500, 'INTERNAL_ERROR', 'Erreur interne. Réessayez plus tard ; si le problème persiste, contactez le support.');
}
