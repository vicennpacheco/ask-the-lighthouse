import cards from "./cards.json" with { type: "json" };

export const CONTACT_EMAIL = "vpa.2007.vpa@gmail.com";
export const CONTACT_MAILTO = `mailto:${CONTACT_EMAIL}`;
export const MAX_CARDS_PER_ANSWER = 3;

export const ALLOWED_URLS = new Set([
  CONTACT_MAILTO,
  "https://github.com/vicennpacheco",
  "https://www.linkedin.com/in/vicente-pacheco-aguilera-89a660393",
  "https://github.com/vicennpacheco/esa-adb-audit",
  "https://github.com/vicennpacheco/AST-Navigator-MCP",
  "https://github.com/vicennpacheco/baby-tracker",
  "https://github.com/vicennpacheco/QA-Bot",
]);

export const CARDS = Object.freeze(cards);
export const CARD_MAP = new Map(cards.map((card) => [card.id, card]));
export const ALL_CARD_IDS = Object.freeze(cards.map((card) => card.id));

export function isAllowedUrl(url) {
  return typeof url === "string" && ALLOWED_URLS.has(url);
}

export function selectApprovedCards(candidateIds, lang = "en") {
  if (!Array.isArray(candidateIds)) return [];
  const chosenLang = lang === "es" ? "es" : "en";
  const seen = new Set();
  const result = [];

  for (const id of candidateIds) {
    if (typeof id !== "string" || seen.has(id)) continue;
    const card = CARD_MAP.get(id);
    if (!card) continue;
    seen.add(id);

    let safeLink = null;
    if (card.link && isAllowedUrl(card.link.url)) {
      safeLink = {
        url: card.link.url,
        label: chosenLang === "es" ? card.link.labelEs : card.link.labelEn,
      };
    }

    result.push({
      id: card.id,
      text: chosenLang === "es" ? card.es : card.en,
      link: safeLink,
    });

    if (result.length >= MAX_CARDS_PER_ANSWER) break;
  }

  return result;
}

export function buildUnknownPayload(lang = "en") {
  const chosenLang = lang === "es" ? "es" : "en";
  return {
    ok: true,
    lang: chosenLang,
    unknown: true,
    cards: [],
    message:
      chosenLang === "es"
        ? "No tengo eso apuntado. Puedes escribir directamente a Vicente."
        : "I don't have that written down. You can write to Vicente directly.",
    contactEmail: CONTACT_EMAIL,
    contactLink: {
      url: CONTACT_MAILTO,
      label: CONTACT_EMAIL,
    },
  };
}
