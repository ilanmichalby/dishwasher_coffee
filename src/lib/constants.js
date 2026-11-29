// One place for the appliance IDs. `APPLIANCE_IDS` is keyed by a short,
// URL-safe alias because a dumb Wi-Fi button (/api/button?device=milky) can
// only hold one fixed URL — a raw haId in a button's config is unreadable and
// impossible to verify at a glance.
export const APPLIANCE_IDS = {
  milky: '401020522686007368',
  meaty: '403120522686006531',
  coffee: '9103117a-3163-4aa6-a4fb-b0a50acf832a',
};

export const COFFEE_ID = APPLIANCE_IDS.coffee;

export const APPLIANCE_NAMES = {
  [APPLIANCE_IDS.milky]: 'מדיח חלבי',
  [APPLIANCE_IDS.meaty]: 'מדיח בשרי',
  [APPLIANCE_IDS.coffee]: 'מכונת קפה',
};
