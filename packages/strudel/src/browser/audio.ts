import type { Hap } from '@strudel/core'
import { aliasBank, getAudioContext, initAudio, registerSynthSounds, samples, webaudioOutput } from '@strudel/webaudio'
import type { ErrorReporter } from './errors'

const sampleHost = 'https://strudel.b-cdn.net'

let audioReady: Promise<void> | undefined
let hasLoadedSamples = false

const loadSamples = () => {
    if (hasLoadedSamples) {
        return
    }

    hasLoadedSamples = true
    registerSynthSounds()
    Promise.all([
        samples('github:tidalcycles/dirt-samples'),
        samples(sampleHost + '/tidal-drum-machines.json', sampleHost + '/tidal-drum-machines/machines/')
            .then(() => aliasBank(sampleHost + '/tidal-drum-machines-alias.json')),
    ]).catch(() => {
        hasLoadedSamples = false
    })
}

const isSilentValue = (value: unknown) => {
    if (typeof value !== 'object' || value === null) {
        return false
    }

    const gain = 'gain' in value ? Number(value.gain) : 1
    const postgain = 'postgain' in value ? Number(value.postgain) : 1
    return gain === 0 || postgain === 0
}

export const createAudio = (errors: ErrorReporter, onBlockedSound?: () => void) => {
    const context = getAudioContext()
    let shouldBeMuted = true
    let isMuted = true
    let audioOffset = 0
    let muteOffset = 0
    let transition: Promise<void> = Promise.resolve()

    const enqueue = (run: () => Promise<void>) => {
        const next = transition.then(run, run)
        transition = next.catch(() => {})
        return next
    }

    const getTime = () => isMuted ? performance.now() / 1000 + muteOffset : context.currentTime + audioOffset

    const play = (hap: Hap, time: number, cps: number) => {
        const { onSchedule, dominantSchedule, locations } = hap.context
        const outputTime = time - audioOffset

        const attempt = (run: () => unknown) => {
            Promise.resolve().then(run).catch((error) => errors.report(error, locations))
        }

        if (!(onSchedule && dominantSchedule)) {
            if (!isMuted) {
                attempt(() => webaudioOutput(hap, outputTime, cps))
            } else if (!isSilentValue(hap.value)) {
                onBlockedSound?.()
            }
        }

        if (onSchedule) {
            attempt(() => onSchedule(hap, time, cps))
        }
    }

    const unmute = () => {
        shouldBeMuted = false

        return enqueue(async () => {
            if (shouldBeMuted) {
                return
            }

            await context.resume()

            audioReady ??= initAudio().catch((error: unknown) => {
                audioReady = undefined
                throw error
            })

            await audioReady

            if (shouldBeMuted) {
                await context.suspend()
                return
            }

            if (isMuted) {
                audioOffset = getTime() - context.currentTime
                isMuted = false
            }
        })
    }

    const mute = () => {
        shouldBeMuted = true

        return enqueue(async () => {
            if (!isMuted) {
                muteOffset = context.currentTime + audioOffset - performance.now() / 1000
                isMuted = true
            }

            await context.suspend()
        })
    }

    loadSamples()

    return { getTime, play, unmute, mute, getOutputLatency: () => context.outputLatency || 0 }
}
