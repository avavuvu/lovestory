import { Hap, Pattern, register, signal, TimeSpan, type HitLength } from '@strudel/core'

const smoothValue = (value: number) => {
    const clamped = Math.min(Math.max(value, 0), 1)
    return clamped * clamped * (3 - 2 * clamped)
}

const findGaps = (span: TimeSpan, events: ReadonlyArray<Hap>): Array<Hap<number>> => {
    if (events.length === 0) {
        return [new Hap(undefined, span, 0, {})]
    }

    const sorted = [...events].sort((a, b) => a.part.begin.lt(b.part.begin) ? -1 : a.part.begin.gt(b.part.begin) ? 1 : 0)
    const gaps: Array<Hap<number>> = []
    let cursor = span.begin

    for (const event of sorted) {
        if (event.part.begin.gt(cursor)) {
            gaps.push(new Hap(undefined, new TimeSpan(cursor, event.part.begin), 0, {}))
        }

        cursor = cursor.max(event.part.end)
    }

    if (cursor.lt(span.end)) {
        gaps.push(new Hap(undefined, new TimeSpan(cursor, span.end), 0, {}))
    }

    return gaps
}

export const fillGaps = <Value>(pattern: Pattern<Value>) => new Pattern<Value | number>((state) => {
    const events = pattern.query(state)
    return [...events, ...findGaps(state.span, events)]
})

const markHits = (pattern: Pattern) => new Pattern<number>((state) => {
    const events = pattern.query(state).filter((hap) => hap.whole !== undefined)
    const marked = events.map((hap) => new Hap(hap.whole, hap.part, 1, hap.context))
    return [...marked, ...findGaps(state.span, events)]
})

const fadeAfterOnsets = (length: number, pattern: Pattern) => signal((time) => {
    const now = Number(time)

    if (now < 0) {
        return 0
    }

    const start = Math.max(0, now - length)
    const onsets = [...pattern.queryArc(start, now), ...pattern.queryArc(now, now)]
        .flatMap((hap) => hap.whole === undefined ? [] : [Number(hap.whole.begin)])
        .filter((onset) => onset <= now && onset >= start)

    if (onsets.length === 0) {
        return 0
    }

    return 1 - (now - Math.max(...onsets)) / length
})

const defaultHitLength = 0.2

const registeredHits = register('hits', (length: number, pattern: Pattern) => length > 0 ? fadeAfterOnsets(length, pattern) : markHits(pattern))

export const hits = (...values: ReadonlyArray<unknown>) => values.length === 1 ? registeredHits(defaultHitLength, values[0]) : registeredHits(...values)

const patternedHits = Pattern.prototype.hits

export const hitsMethod = function (this: Pattern, ...lengths: ReadonlyArray<HitLength>) {
    return lengths.length > 0 ? patternedHits.call(this, ...lengths) : patternedHits.call(this, defaultHitLength)
}

const searchCycles = 8

const glideDepth = 8

const findLastEvent = (pattern: Pattern, time: number, isInclusive: boolean) => {
    if (time < 0) {
        return undefined
    }

    for (let cycle = 0; cycle < searchCycles; cycle += 1) {
        const end = time - cycle

        if (end < 0 || (end === 0 && !isInclusive)) {
            break
        }

        const start = Math.max(0, end - 1)
        const found = cycle === 0 ? [...pattern.queryArc(start, end), ...pattern.queryArc(end, end)] : pattern.queryArc(start, end)
        let latest: Hap | undefined

        for (const hap of found) {
            if (hap.whole === undefined) {
                continue
            }

            const onset = Number(hap.whole.begin)
            const isBefore = isInclusive ? onset <= time : onset < time

            if (onset >= 0 && isBefore && (latest === undefined || onset > Number(latest.whole?.begin))) {
                latest = hap
            }
        }

        if (latest) {
            return latest
        }

        if (start === 0) {
            break
        }
    }

    return undefined
}

const getGlideValue = (pattern: Pattern, length: number, time: number, isInclusive: boolean, depth: number): number => {
    const current = findLastEvent(pattern, time, isInclusive)

    if (current?.whole === undefined) {
        return 0
    }

    const target = Number(current.value)
    const onset = Number(current.whole.begin)
    const progress = length > 0 ? (time - onset) / length : 1

    if (progress >= 1 || depth === 0) {
        return target
    }

    const start = getGlideValue(pattern, length, onset, false, depth - 1)
    return start + (target - start) * progress
}

export const glide = register('glide', (length: number, pattern: Pattern) => signal((time) => getGlideValue(pattern, length, Number(time), true, glideDepth)))

export const smooth = register('smooth', (pattern: Pattern<number>) => pattern.fmap(smoothValue))
