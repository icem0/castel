/**
 * Central icon set of the castel design system.
 *
 * Every symbol in the app (top-nav, bottom-nav, settings menu, buttons,
 * status markers, toasts) is drawn from this single map, so the visual
 * language stays recognisable everywhere. Keys are semantic names, values
 * are the inner SVG markup.
 *
 * Drawing rules (keep them when adding an icon):
 *   - 24x24 grid, live area 3..21 (2px safety margin on every side)
 *   - outline only, `stroke-width` comes from the `--icon-stroke` token
 *     (1.75 by default), round caps and joins
 *   - rectangles get `rx="2"` (larger containers `rx="3"`), never sharp
 *   - no fills, except tiny dots that stand for a point (r <= 1)
 *   - one idea per icon, at most ~4 primitives so it reads at 16px
 *
 * `AppIcon` wraps the markup in `<svg viewBox="0 0 24 24" fill="none"
 * stroke="currentColor">`, so icons inherit the surrounding text colour and
 * follow the theme. The markup is static and trusted (never user input).
 */
export const ICONS: Record<string, string> = {
  // ---------- Main navigation ----------
  dashboard:
    '<rect x="3" y="3" width="7.5" height="9" rx="2"/>' +
    '<rect x="13.5" y="3" width="7.5" height="5" rx="2"/>' +
    '<rect x="13.5" y="11" width="7.5" height="10" rx="2"/>' +
    '<rect x="3" y="15" width="7.5" height="6" rx="2"/>',

  // Shipping box: the article in the warehouse.
  artikel:
    '<path d="M21 8 12 3 3 8v8l9 5 9-5z"/>' +
    '<path d="m3 8 9 5 9-5"/>' +
    '<path d="M12 13v8"/>' +
    '<path d="m7.5 5.5 9 5"/>',

  // Two opposed arrows: stock goes in and out.
  buchungen:
    '<path d="M7 20V5"/>' +
    '<path d="m3 9 4-4 4 4"/>' +
    '<path d="M17 4v15"/>' +
    '<path d="m21 15-4 4-4-4"/>',

  // Barcode inside a viewfinder.
  scan:
    '<path d="M3 8V5a2 2 0 0 1 2-2h3"/>' +
    '<path d="M16 3h3a2 2 0 0 1 2 2v3"/>' +
    '<path d="M21 16v3a2 2 0 0 1-2 2h-3"/>' +
    '<path d="M8 21H5a2 2 0 0 1-2-2v-3"/>' +
    '<path d="M7.5 8v8M10.5 8v8M13.5 8v8M16.5 8v8"/>',

  // Gauge needle pointing low.
  mindestbestand:
    '<path d="M3.5 16a8.5 8.5 0 1 1 17 0"/>' +
    '<path d="m12 16-4-4"/>' +
    '<circle cx="12" cy="16" r="1"/>' +
    '<path d="M3 20h18"/>',

  // Clipboard with a check mark: counting stock.
  inventur:
    '<rect x="5" y="4" width="14" height="17" rx="2"/>' +
    '<path d="M9 4V3h6v1"/>' +
    '<path d="m9 13 2 2 4-4"/>',

  // Battery with a swap bolt.
  akkutausch:
    '<rect x="3" y="7" width="16" height="10" rx="2"/>' +
    '<path d="M21 10.5v3"/>' +
    '<path d="m11.5 9-2 3h3l-2 3"/>',

  // Cog wheel with eight teeth: the universally known settings symbol.
  einstellungen:
    '<path d="M18.63 10.47L20.91 10.75L20.91 13.25L18.63 13.53A6.8 6.8 0 0 1 17.77 15.6L19.19 17.42L17.42 19.19L15.6 17.77A6.8 6.8 0 0 1 13.53 18.63L13.25 20.91L10.75 20.91L10.47 18.63A6.8 6.8 0 0 1 8.4 17.77L6.58 19.19L4.81 17.42L6.23 15.6A6.8 6.8 0 0 1 5.37 13.53L3.09 13.25L3.09 10.75L5.37 10.47A6.8 6.8 0 0 1 6.23 8.4L4.81 6.58L6.58 4.81L8.4 6.23A6.8 6.8 0 0 1 10.47 5.37L10.75 3.09L13.25 3.09L13.53 5.37A6.8 6.8 0 0 1 15.6 6.23L17.42 4.81L19.19 6.58L17.77 8.4A6.8 6.8 0 0 1 18.63 10.47Z"/>' +
    '<circle cx="12" cy="12" r="2.75"/>',

  // Question mark in a circle: opens the central help for the current page.
  hilfe:
    '<circle cx="12" cy="12" r="9"/>' +
    '<path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6"/>' +
    '<circle cx="12" cy="17" r="0.75"/>',

  // ---------- Settings menu ----------
  // Warehouse building: storage locations.
  standorte:
    '<path d="M3 21V9l9-5 9 5v12"/>' + '<path d="M7 21v-8h10v8"/>' + '<path d="M7 17h10"/>',

  stammdaten:
    '<ellipse cx="12" cy="6" rx="8" ry="3"/>' +
    '<path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6"/>' +
    '<path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',

  daten:
    '<rect x="3" y="4" width="18" height="6" rx="2"/>' +
    '<rect x="3" y="14" width="18" height="6" rx="2"/>' +
    '<circle cx="7" cy="7" r="0.75"/>' +
    '<circle cx="7" cy="17" r="0.75"/>',

  tools:
    '<path d="M14.5 6.5a4 4 0 0 0 5 5L21 13l-8 8-3-3 8-8"/>' +
    '<path d="M14.5 6.5 17 4a4 4 0 0 1 3 3l-2.5 2.5"/>' +
    '<path d="M3 21l6-6"/>',

  administration:
    '<path d="M12 3 4 6v6c0 4.4 3.4 8 8 9 4.6-1 8-4.6 8-9V6z"/>' + '<path d="m9 12 2 2 4-4"/>',

  account: '<circle cx="12" cy="8" r="4"/>' + '<path d="M4.5 21a7.5 7.5 0 0 1 15 0"/>',

  passwort:
    '<rect x="4" y="10" width="16" height="11" rx="2"/>' +
    '<path d="M8 10V7a4 4 0 0 1 8 0v3"/>' +
    '<path d="M12 14.5v2.5"/>',

  info:
    '<circle cx="12" cy="12" r="9"/>' +
    '<path d="M12 11v5"/>' +
    '<circle cx="12" cy="8" r="0.75"/>',

  notifications: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/>' + '<path d="M10 21h4"/>',

  etiketten: '<path d="M3 12V5a2 2 0 0 1 2-2h7l9 9-9 9z"/>' + '<circle cx="8" cy="8" r="1.5"/>',

  archiv:
    '<rect x="3" y="4" width="18" height="5" rx="2"/>' +
    '<path d="M5 9v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9"/>' +
    '<path d="M10 13h4"/>',

  kommission:
    '<rect x="3" y="7" width="18" height="13" rx="2"/>' +
    '<path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>' +
    '<path d="M3 13h18"/>',

  hersteller: '<path d="M3 21V10l6 4v-4l6 4V5h6v16z"/>' + '<path d="M7 17h2M12 17h2M17 17h1"/>',

  katalog:
    '<path d="M4 19V5a2 2 0 0 1 2-2h14v15H6a2 2 0 0 0-2 2 2 2 0 0 0 2 2h14"/>' +
    '<path d="M9 7h7M9 11h5"/>',

  import:
    '<path d="M12 3v12"/>' +
    '<path d="m7 10 5 5 5-5"/>' +
    '<path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',

  benutzer:
    '<circle cx="9" cy="8" r="3.5"/>' +
    '<path d="M3 20a6 6 0 0 1 12 0"/>' +
    '<path d="M16 4.5a3.5 3.5 0 0 1 0 7"/>' +
    '<path d="M18 14.5a6 6 0 0 1 3 5.5"/>',

  rollen:
    '<path d="M12 3 4 6v6c0 4.4 3.4 8 8 9 4.6-1 8-4.6 8-9V6z"/>' +
    '<circle cx="12" cy="10" r="2"/>' +
    '<path d="M8.5 16a4 4 0 0 1 7 0"/>',

  entwicklung: '<path d="m8 7-5 5 5 5"/>' + '<path d="m16 7 5 5-5 5"/>' + '<path d="m14 4-4 16"/>',

  geraet: '<rect x="6" y="3" width="12" height="18" rx="3"/>' + '<path d="M11 17.5h2"/>',

  backup:
    '<path d="M3.5 12a8.5 8.5 0 1 0 2.5-6"/>' +
    '<path d="M3 3v4.5h4.5"/>' +
    '<path d="M12 8v4l3 2"/>',

  apiKey:
    '<circle cx="8" cy="15" r="4"/>' +
    '<path d="m10.8 12.2 9.2-9.2"/>' +
    '<path d="m17 6 3 3"/>' +
    '<path d="m14.5 8.5 2 2"/>',

  allgemein:
    '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/>' +
    '<circle cx="16" cy="6" r="2"/>' +
    '<circle cx="10" cy="12" r="2"/>' +
    '<circle cx="18" cy="18" r="2"/>',

  akkuTypen:
    '<rect x="3" y="7" width="16" height="10" rx="2"/>' +
    '<path d="M21 10.5v3"/>' +
    '<path d="M7 10.5v3M11 10.5v3"/>',

  artikelTypen:
    '<rect x="3" y="3" width="7.5" height="7.5" rx="2"/>' +
    '<circle cx="17.25" cy="6.75" r="3.75"/>' +
    '<path d="m6.75 13.5 4 7h-8z"/>' +
    '<rect x="13.5" y="13.5" width="7.5" height="7.5" rx="3.75"/>',

  erscheinung:
    '<path d="M12 3a9 9 0 0 0 0 18c1.1 0 1.6-.8 1.6-1.6 0-.5-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1 0-.9.7-1.6 1.6-1.6H16a5 5 0 0 0 5-5c0-4.1-4-7.6-9-7.6z"/>' +
    '<circle cx="7.5" cy="11.5" r="1"/>' +
    '<circle cx="10.5" cy="7.5" r="1"/>' +
    '<circle cx="15.5" cy="8.5" r="1"/>',

  sonne:
    '<circle cx="12" cy="12" r="4"/>' +
    '<path d="M12 3v1.5M12 19.5V21M3 12h1.5M19.5 12H21M5.6 5.6l1.1 1.1M17.3 17.3l1.1 1.1M5.6 18.4l1.1-1.1M17.3 6.7l1.1-1.1"/>',
  mond: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',

  // ---------- Booking types ----------
  einlagerung:
    '<path d="M12 3v11"/>' +
    '<path d="m7.5 9.5 4.5 4.5 4.5-4.5"/>' +
    '<path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
  entnahme:
    '<path d="M12 15V4"/>' +
    '<path d="M7.5 8.5 12 4l4.5 4.5"/>' +
    '<path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
  umlagerung:
    '<path d="M4 8h15"/>' +
    '<path d="m15 4 4 4-4 4"/>' +
    '<path d="M20 16H5"/>' +
    '<path d="m9 12-4 4 4 4"/>',

  // ---------- Generic UI ----------
  copy:
    '<rect x="9" y="9" width="12" height="12" rx="2"/>' +
    '<path d="M5 15a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2"/>',
  check: '<path d="m4.5 12.5 5 5 10-11"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  suche: '<circle cx="11" cy="11" r="7"/>' + '<path d="m20 20-4-4"/>',
  fehler:
    '<circle cx="12" cy="12" r="9"/>' +
    '<path d="M12 7.5v5"/>' +
    '<circle cx="12" cy="16" r="0.75"/>',
  warnung:
    '<path d="M10.3 4.2 2.8 17.5A2 2 0 0 0 4.5 20.5h15a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z"/>' +
    '<path d="M12 9.5v4"/>' +
    '<circle cx="12" cy="17" r="0.75"/>',
  erfolg: '<circle cx="12" cy="12" r="9"/>' + '<path d="m8 12.5 2.5 2.5L16 9.5"/>',
  offen: '<circle cx="12" cy="12" r="8"/>',
  warenkorb:
    '<path d="M3 4h2l2.4 11.2a2 2 0 0 0 2 1.6h7.7a2 2 0 0 0 1.9-1.5L21 8H6.2"/>' +
    '<circle cx="10" cy="20.5" r="0.75"/>' +
    '<circle cx="17" cy="20.5" r="0.75"/>',
  abmelden: '<path d="M12 3v8"/>' + '<path d="M7.1 6.6a7.5 7.5 0 1 0 9.8 0"/>',
  pfeilHoch: '<path d="M12 19V5"/>' + '<path d="m6 11 6-6 6 6"/>',
  pfeilRunter: '<path d="M12 5v14"/>' + '<path d="m6 13 6 6 6-6"/>',
  chevronRechts: '<path d="m9 6 6 6-6 6"/>',
  chevronRunter: '<path d="m6 9 6 6 6-6"/>',
  // Speech bubble: free-text comment attached to a booking.
  kommentar:
    '<path d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8l-4 4v-4a2 2 0 0 1-2-2z"/>',
  // Push pin: a commission pinned to the top of the booking dropdown.
  pin:
    '<path d="M9 3h6"/>' + '<path d="M10 3v5.5L7 13v2h10v-2l-3-4.5V3"/>' + '<path d="M12 15v6"/>',
}

/** Names of all icons in the set; handy for tests and pickers. */
export const ICON_NAMEN: readonly string[] = Object.keys(ICONS)
