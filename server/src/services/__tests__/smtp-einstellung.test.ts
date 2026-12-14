// SMTP settings from the admin UI: encryption of the password, validation
// of the input, and that the public view never carries the password.

import { describe, expect, it } from 'vitest'
import {
  absenderGueltig,
  smtpBereit,
  zerlegeAbsender,
  ausGespeichert,
  entschluessele,
  oeffentlich,
  smtpEingabeSchema,
  verschluessele,
} from '../smtp-einstellung.js'

const SECRET_A = 'a'.repeat(40)
const SECRET_B = 'b'.repeat(40)

describe('Passwort-Verschlüsselung', () => {
  it('Rundreise mit demselben Secret', () => {
    const v = verschluessele('geheim äöü', SECRET_A)
    expect(v.startsWith('v1.')).toBe(true)
    expect(v).not.toContain('geheim')
    expect(entschluessele(v, SECRET_A)).toBe('geheim äöü')
  })

  it('zufälliger IV: gleiches Passwort ergibt unterschiedliche Werte', () => {
    expect(verschluessele('x', SECRET_A)).not.toBe(verschluessele('x', SECRET_A))
  })

  it('anderes Secret oder manipulierter Wert ergibt null', () => {
    const v = verschluessele('geheim', SECRET_A)
    expect(entschluessele(v, SECRET_B)).toBeNull()
    const teile = v.split('.')
    teile[3] = Buffer.from('anders').toString('base64url')
    expect(entschluessele(teile.join('.'), SECRET_A)).toBeNull()
    expect(entschluessele('klartext', SECRET_A)).toBeNull()
  })
})

describe('gespeicherte Einstellung', () => {
  const basis = {
    aktiv: true,
    host: 'smtp.example.com',
    port: 587,
    benutzer: 'castel',
    absender: 'castel@example.com',
    sammelStunde: 7,
  }

  it('entschlüsselt das Passwort', () => {
    const k = ausGespeichert({ ...basis, passwort: verschluessele('pw', SECRET_A) }, SECRET_A)
    expect(k).toMatchObject({ quelle: 'ui', passwort: 'pw', passwortUnlesbar: false })
  })

  it('meldet ein unlesbares Passwort, wenn JWT_SECRET gewechselt hat', () => {
    const k = ausGespeichert({ ...basis, passwort: verschluessele('pw', SECRET_A) }, SECRET_B)
    expect(k).toMatchObject({ passwort: '', passwortUnlesbar: true })
  })

  it('öffentliche Sicht enthält kein Passwort', () => {
    const k = ausGespeichert({ ...basis, passwort: verschluessele('pw', SECRET_A) }, SECRET_A)
    const o = oeffentlich(k)
    expect(JSON.stringify(o)).not.toContain('pw"')
    expect(o).not.toHaveProperty('passwort')
    expect(o).toMatchObject({ konfiguriert: true, passwortGesetzt: true })
  })
})

describe('Eingabe-Validierung', () => {
  const gut = {
    aktiv: true,
    host: 'smtp.example.com',
    port: 587,
    benutzer: 'castel',
    passwort: 'pw',
    absender: 'Castel Lager <lager@example.com>',
    sammelStunde: 7,
  }

  it('akzeptiert eine gültige Eingabe, Passwort ist optional', () => {
    expect(smtpEingabeSchema.safeParse(gut).success).toBe(true)
    const { passwort: _p, ...ohne } = gut
    expect(smtpEingabeSchema.safeParse(ohne).success).toBe(true)
  })

  it('lehnt Header-Injection, fremde Felder und fehlenden Host ab', () => {
    expect(smtpEingabeSchema.safeParse({ ...gut, host: 'smtp.example.com\r\nX' }).success).toBe(
      false,
    )
    expect(smtpEingabeSchema.safeParse({ ...gut, host: 'a b' }).success).toBe(false)
    expect(smtpEingabeSchema.safeParse({ ...gut, passwort: 'a\nb' }).success).toBe(false)
    expect(smtpEingabeSchema.safeParse({ ...gut, absender: 'x@y.de\r\nBcc: z@y.de' }).success).toBe(
      false,
    )
    expect(smtpEingabeSchema.safeParse({ ...gut, extra: 1 }).success).toBe(false)
    expect(smtpEingabeSchema.safeParse({ ...gut, host: '' }).success).toBe(false)
    expect(smtpEingabeSchema.safeParse({ ...gut, host: '', aktiv: false }).success).toBe(true)
    expect(smtpEingabeSchema.safeParse({ ...gut, port: 0 }).success).toBe(false)
  })

  it('Absender: Adresse oder Name <Adresse>', () => {
    expect(absenderGueltig('lager@example.com')).toBe(true)
    expect(absenderGueltig('Castel <lager@example.com>')).toBe(true)
    expect(absenderGueltig('kein-at')).toBe(false)
    expect(absenderGueltig('<lager@example.com>')).toBe(false)
  })
})

describe('Office 365', () => {
  const GUID = '11111111-2222-3333-4444-555555555555'
  const o365 = {
    aktiv: true,
    methode: 'office365' as const,
    host: '',
    port: 587,
    benutzer: '',
    absender: 'Castel <lager@contoso.com>',
    sammelStunde: 7,
    tenantId: 'contoso.onmicrosoft.com',
    clientId: GUID,
    clientSecret: 'secret-wert',
  }

  it('Eingabe: kein Host nötig, Tenant und Client-ID werden geprüft', () => {
    expect(smtpEingabeSchema.safeParse(o365).success).toBe(true)
    expect(smtpEingabeSchema.safeParse({ ...o365, tenantId: GUID }).success).toBe(true)
    expect(smtpEingabeSchema.safeParse({ ...o365, tenantId: '' }).success).toBe(false)
    expect(smtpEingabeSchema.safeParse({ ...o365, tenantId: 'a/b' }).success).toBe(false)
    expect(smtpEingabeSchema.safeParse({ ...o365, clientId: 'keine-guid' }).success).toBe(false)
    expect(smtpEingabeSchema.safeParse({ ...o365, clientSecret: 'a\r\nb' }).success).toBe(false)
    expect(smtpEingabeSchema.safeParse({ ...o365, methode: 'exchange' }).success).toBe(false)
  })

  it('alte gespeicherte Zeilen ohne Methode gelten als SMTP', () => {
    const k = ausGespeichert(
      {
        aktiv: true,
        host: 'smtp.example.com',
        port: 587,
        benutzer: '',
        passwort: null,
        absender: 'a@b.de',
        sammelStunde: 7,
      },
      SECRET_A,
    )
    expect(k).toMatchObject({ methode: 'smtp', clientSecret: '', clientSecretUnlesbar: false })
    expect(smtpBereit(k)).toBe(true)
  })

  it('Secret verschlüsselt, bereit nur mit Secret, öffentlich ohne Secret', () => {
    const { clientSecret, ...rest } = o365
    const k = ausGespeichert(
      { ...rest, passwort: null, clientSecret: verschluessele(clientSecret, SECRET_A) },
      SECRET_A,
    )
    expect(k.clientSecret).toBe('secret-wert')
    expect(smtpBereit(k)).toBe(true)
    expect(smtpBereit({ ...k, clientSecret: '' })).toBe(false)
    const o = oeffentlich(k)
    expect(JSON.stringify(o)).not.toContain('secret-wert')
    expect(o).toMatchObject({ methode: 'office365', clientSecretGesetzt: true, konfiguriert: true })

    const falsch = ausGespeichert(
      { ...rest, passwort: null, clientSecret: verschluessele(clientSecret, SECRET_A) },
      SECRET_B,
    )
    expect(falsch).toMatchObject({ clientSecret: '', clientSecretUnlesbar: true })
  })

  it('zerlegeAbsender', () => {
    expect(zerlegeAbsender('Castel <lager@contoso.com>')).toEqual({
      name: 'Castel',
      adresse: 'lager@contoso.com',
    })
    expect(zerlegeAbsender('lager@contoso.com')).toEqual({
      name: null,
      adresse: 'lager@contoso.com',
    })
  })
})
