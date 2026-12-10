// Étape 5 : on LISTE CE QUI SORT (liste blanche), on ne retire pas ce qui est interdit.
// Une colonne ajoutée demain à la table users ne sort donc jamais tant que personne
// ne l'ajoute ici volontairement. Toutes les réponses passent par ces fonctions.

const CURRENCY = 'EUR';

export function publicUser(row) {
  return {
    id: row.id,
    firstName: row.first_name,
    lastNameInitial: row.last_name ? `${row.last_name[0]}.` : null,
    memberSince: row.created_at,
  };
}

export function orderSummary(row) {
  return {
    id: row.id,
    userId: row.user_id, // jamais l'objet user complet
    restaurantId: row.restaurant_id,
    status: row.status,
    totalCents: row.total_cents,
    currency: CURRENCY,
    createdAt: row.created_at,
  };
}

// Étape 7 : subtotalCents, discountCents et promoCode sont des AJOUTS.
// Aucun champ existant n'a été renommé ni retiré : totalCents garde son sens (montant à payer).
export function orderDetail(row, items) {
  return {
    ...orderSummary(row),
    items: items.map((i) => ({
      dishId: i.dish_id,
      name: i.name,
      unitPriceCents: i.unit_price_cents,
      quantity: i.quantity,
    })),
    subtotalCents: row.subtotal_cents,
    discountCents: row.discount_cents,
    promoCode: row.promo_code,
  };
}

export function payment(row) {
  return {
    id: row.id,
    orderId: row.order_id,
    amountCents: row.amount_cents,
    currency: CURRENCY,
    method: row.method,
    status: 'succeeded',
    createdAt: row.created_at,
  };
}

export function courierPosition(row) {
  return { courierId: row.courier_id, lat: row.lat, lng: row.lng, updatedAt: row.updated_at };
}
