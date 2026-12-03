import type { Uniform } from '@lovestory/core'
import { isPattern, pure, type Hap, type Pattern } from '@strudel/core'
import { readColor } from './colors'
import type { Location, WarningList } from '../evaluation/warnings'

export interface ValueReader {
    values: ReadonlyArray<number>
    updateValues: (time: number) => Array<Hap>
}

const fallbackColor: ReadonlyArray<number> = [0, 0, 0, 1]

const maximumOnsetSearch = 1

export const createValueReader = (uniforms: ReadonlyArray<Uniform>, warnings: WarningList): ValueReader => {
    const values = uniforms.map((uniform) => uniform.defaultValue)
    let lastTime: number | undefined

    const encodeColor = (value: unknown, channel: number, locations: ReadonlyArray<Location>) => {
        const color = readColor(value)

        if (!color) {
            warnings.add({ kind: 'invalidColor', value }, { locations, search: typeof value === 'string' ? { text: value } : undefined })
        }

        return (color ?? fallbackColor)[channel] ?? 0
    }

    const encodeValue = (uniform: Uniform, value: unknown, locations: ReadonlyArray<Location>) => {
        const encoded = uniform.colorChannel === undefined ? uniform.encode(value) : encodeColor(value, uniform.colorChannel, locations)
        return Number.isFinite(encoded) ? encoded : uniform.defaultValue
    }

    const dynamic = uniforms.flatMap((uniform, index) => {
        if (isPattern(uniform.value) || uniform.isOnset) {
            return [{ uniform, index, pattern: isPattern(uniform.value) ? uniform.value : pure(uniform.value) }]
        }

        values[index] = encodeValue(uniform, uniform.value, [])
        return []
    })

    const hasOnset = (pattern: Pattern, from: number, time: number, isReset: boolean) => pattern.queryArc(from, time)
        .some((hap) => {
            if (hap.whole === undefined) {
                return false
            }

            const begin = Number(hap.whole.begin)
            return isReset ? begin === time : begin >= from && begin < time
        })

    const updateValues = (time: number) => {
        const previous = lastTime
        const isReset = previous === undefined || previous > time
        const from = isReset ? time : Math.max(previous, time - maximumOnsetSearch)
        const hapsByPattern = new Map<Pattern, Array<Hap>>()
        lastTime = time

        for (const { uniform, index, pattern } of dynamic) {
            const found = hapsByPattern.get(pattern) ?? pattern.queryArc(time, time)
            hapsByPattern.set(pattern, found)

            if (uniform.isOnset) {
                values[index] = hasOnset(pattern, from, time, isReset) ? 1 : 0
            } else if (found.length > 0) {
                values[index] = encodeValue(uniform, found[0].value, found[0].context.locations ?? [])
            }
        }

        return Array.from(hapsByPattern.values()).flat()
    }

    return { values, updateValues }
}
