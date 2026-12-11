// Short confirmation for a recognised scan or a saved booking: a beep and
// a vibration, so the user does not have to look at the screen. Both are
// best effort; browsers without the APIs simply stay silent.

import { feedbackAktiv } from './einstellungen'

let audio: AudioContext | null = null

function piep(frequenz: number, dauerMs: number): void {
  const Ctx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctx) return
  audio ??= new Ctx()
  const osc = audio.createOscillator()
  const gain = audio.createGain()
  osc.type = 'sine'
  osc.frequency.value = frequenz
  gain.gain.value = 0.08
  osc.connect(gain).connect(audio.destination)
  const jetzt = audio.currentTime
  osc.start(jetzt)
  osc.stop(jetzt + dauerMs / 1000)
}

export type FeedbackArt = 'scan' | 'gebucht'

export function scanFeedback(art: FeedbackArt = 'scan'): void {
  if (!feedbackAktiv.value) return
  try {
    navigator.vibrate?.(art === 'scan' ? 40 : [40, 60, 40])
  } catch {
    /* ignore */
  }
  try {
    piep(art === 'scan' ? 1760 : 1320, art === 'scan' ? 70 : 120)
  } catch {
    /* ignore: autoplay policy or no audio device */
  }
}
