// Notification-Gateway: Schnittstelle für die Auslieferung von
// Mindestbestand-Ereignissen an externe Kanäle.
//
// Hintergrund: der Sync-Resolver (`sync/resolver.ts`) schreibt jedes
// ausgelöste Mindestbestand-Ereignis in die Postgres-Tabelle
// `mindestbestand_ereignisse`. Die PWA liest die Tabelle via
// Snapshot-Endpoint und zeigt sie im Glocken-Panel. Das hier ist die
// Schnittstelle für weitere Kanäle (z. B. tägliche Sammel-Mail an
// Admins), die OHNE Schema-Bruch nachgerüstet werden sollen.
//
// Implementations: `LogNotificationGateway` (pino log only), `SmtpMailGateway`
// in services/mail.ts, and `MailOderLogGateway`, which picks one of the two
// per event depending on the current SMTP settings (admin UI or .env).

import type { FastifyBaseLogger } from 'fastify'
import { SmtpMailGateway } from './mail.js'
import { ladeSmtpKonfig, smtpBereit } from './smtp-einstellung.js'

/**
 * Reduzierte Form eines Mindestbestand-Ereignisses, wie sie an externe
 * Kanäle ausgeliefert wird. Server-only Felder (zustellung_admin_ids,
 * konsumiert_von_mail) bleiben bewusst außen vor.
 */
export interface MindestbestandEvent {
  id: string
  artikelId: string
  standortId: string
  ausloeserBuchungId: string
  bestandDanach: number
  mindestbestand: number
  defizit: number
  erstelltAm: string // ISO
}

/**
 * Schnittstelle für externe Notification-Kanäle. Implementierungen
 * müssen idempotent sein — der Resolver darf denselben Event bei einem
 * Retrigger nicht doppelt zustellen.
 */
export interface NotificationGateway {
  readonly name: string
  /**
   * Liefert ein frisch erzeugtes Mindestbestand-Ereignis aus. Sollte
   * nicht blockieren — der Resolver ist bereits in einer DB-Transaktion
   * und will die Latenz klein halten. Fehler werden geloggt, nicht
   * geworfen (Resolver darf nicht abbrechen, wenn der Notification-
   * Kanal ausfällt).
   */
  dispatchMindestbestandEvent(event: MindestbestandEvent): Promise<void>
}

/**
 * Default-Implementierung: loggt das Event auf info-Level. Aktiv wenn
 * `MAIL_ENABLED=false` (Default). Damit ist die Schnittstelle
 * dokumentiert und die Events sind im Container-Log nachvollziehbar,
 * ohne dass SMTP konfiguriert sein muss.
 */
export class LogNotificationGateway implements NotificationGateway {
  readonly name = 'log'

  constructor(private readonly logger: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>) {}

  async dispatchMindestbestandEvent(event: MindestbestandEvent): Promise<void> {
    this.logger.info(
      {
        event: 'mindestbestand.unterschritten',
        id: event.id,
        artikelId: event.artikelId,
        standortId: event.standortId,
        bestandDanach: event.bestandDanach,
        mindestbestand: event.mindestbestand,
        defizit: event.defizit,
        erstelltAm: event.erstelltAm,
      },
      'Mindestbestand unterschritten (LogGateway)',
    )
  }
}

/**
 * Decides per event: SMTP set up (UI or .env) -> mail, otherwise log only.
 * So SMTP can be configured in the UI without restarting the API.
 */
export class MailOderLogGateway implements NotificationGateway {
  readonly name = 'mail-oder-log'
  private readonly log: LogNotificationGateway
  private readonly smtp: SmtpMailGateway

  constructor(
    private readonly logger: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>,
    private readonly bereit: () => Promise<boolean> = async () => smtpBereit(await ladeSmtpKonfig()),
  ) {
    this.log = new LogNotificationGateway(logger)
    this.smtp = new SmtpMailGateway(logger)
  }

  async dispatchMindestbestandEvent(event: MindestbestandEvent): Promise<void> {
    let mail = false
    try {
      mail = await this.bereit()
    } catch (err) {
      this.logger.error({ err }, '[mail] SMTP-Einstellung nicht lesbar')
    }
    await (mail ? this.smtp : this.log).dispatchMindestbestandEvent(event)
  }
}

export function buildNotificationGateway(opts: {
  logger: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>
}): NotificationGateway {
  return new MailOderLogGateway(opts.logger)
}
