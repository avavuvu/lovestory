import type { TextSettings, Value } from '@lovestory/core'
import { markCanvasChanged } from '@lovestory/webgl'
import { isPattern, type Hap } from '@strudel/core'

export interface TextLayer {
    update: (time: number, width: number, height: number) => Array<Hap>
}

interface TextValues {
    content: string
    font: string
    outline: number
    wrap: number
}

const defaults: TextValues = { content: '', font: 'sans-serif', outline: 0, wrap: 1 }

const emojiFont = 'Twemoji'

const emojiSampleGlyph = '♥'

const genericFonts = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded'])

const glyphColor = '#ffffff'

const measureSize = 100

const lineHeight = 1.2

const margin = 0.05

const outlineScale = 0.05

const maximumAnimatedTextDimension = 1280

const toText = (value: unknown, fallback: string) => typeof value === 'string' || typeof value === 'number' ? String(value) : fallback

const toNumber = (value: unknown, fallback: number) => {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : fallback
    }

    if (typeof value === 'string' && value.trim() !== '') {
        const number = Number(value)
        return Number.isFinite(number) ? number : fallback
    }

    return fallback
}

const formatPrimaryFont = (font: string) => {
    const trimmed = font.trim()

    if (trimmed === '' || genericFonts.has(trimmed.toLowerCase()) || trimmed.includes(',') || trimmed.includes('"') || trimmed.includes("'")) {
        return trimmed || defaults.font
    }

    return JSON.stringify(trimmed)
}

const formatFontFamily = (font: string) => `${JSON.stringify(emojiFont)}, ${formatPrimaryFont(font)}`

const wrapParagraph = (context: CanvasRenderingContext2D, paragraph: string, limit: number) => {
    const lines: Array<string> = []
    let line = ''

    for (const word of paragraph.split(' ')) {
        const candidate = line === '' ? word : line + ' ' + word

        if (line !== '' && context.measureText(candidate).width > limit) {
            lines.push(line)
            line = word
        } else {
            line = candidate
        }
    }

    return [...lines, line]
}

const getLines = (context: CanvasRenderingContext2D, values: TextValues) => {
    const paragraphs = values.content.split('\n')

    if (values.wrap >= 1) {
        return paragraphs
    }

    const widest = Math.max(...paragraphs.map((paragraph) => context.measureText(paragraph).width))
    return paragraphs.flatMap((paragraph) => wrapParagraph(context, paragraph, widest * Math.max(0.01, values.wrap)))
}

const drawText = (context: CanvasRenderingContext2D, values: TextValues, width: number, height: number) => {
    const targetHeight = height * 2

    if (context.canvas.width !== width || context.canvas.height !== targetHeight) {
        context.canvas.width = width
        context.canvas.height = targetHeight
    } else {
        context.clearRect(0, 0, width, targetHeight)
    }

    const family = formatFontFamily(values.font)
    context.font = `${measureSize}px ${family}`

    const lines = getLines(context, values)
    const outline = Math.max(0, values.outline) * outlineScale
    const textWidth = Math.max(...lines.map((line) => context.measureText(line).width)) + outline * measureSize * 2
    const textHeight = lines.length * lineHeight * measureSize + outline * measureSize * 2

    if (lines.every((line) => line === '') || textWidth <= 0 || textHeight <= 0) {
        return
    }

    const size = measureSize * Math.min(width * (1 - 2 * margin) / textWidth, height * (1 - 2 * margin) / textHeight)

    context.font = `${size}px ${family}`
    context.textAlign = 'center'
    context.textBaseline = 'middle'
    context.lineJoin = 'round'
    context.fillStyle = glyphColor
    context.strokeStyle = glyphColor
    context.lineWidth = outline * size * 2

    for (const [index, line] of lines.entries()) {
        const y = height / 2 + (index - (lines.length - 1) / 2) * lineHeight * size
        context.fillText(line, width / 2, y)

        if (outline > 0) {
            context.strokeText(line, width / 2, height + y)
        }
    }
}

export const createTextLayer = (canvas: HTMLCanvasElement, settings: TextSettings): TextLayer => {
    const context = canvas.getContext('2d')
    const attemptedFonts = new Set<string>()
    const maximumDimension = Object.values(settings).some(isPattern) ? maximumAnimatedTextDimension : Infinity
    let current = defaults
    let drawnKey = ''

    const ensureFont = (family: string, text?: string) => {
        const key = `${family}\0${text ?? ''}`

        if (attemptedFonts.has(key)) {
            return
        }

        attemptedFonts.add(key)
        const sample = `${measureSize}px ${family}`

        if (!document.fonts.check(sample, text)) {
            document.fonts.load(sample, text).then((faces) => {
                if (faces.length > 0) {
                    drawnKey = ''
                }
            }, () => {})
        }
    }

    const loadFont = (font: string) => {
        ensureFont(JSON.stringify(emojiFont), emojiSampleGlyph)
        ensureFont(formatPrimaryFont(font))
    }

    return {
        update: (time, width, height) => {
            const found: Array<Hap> = []

            const read = (value: Value | undefined) => {
                if (!isPattern(value)) {
                    return value
                }

                const haps = value.queryArc(time, time)
                found.push(...haps)
                return haps[0]?.value
            }

            current = {
                content: toText(read(settings.content), current.content),
                font: toText(read(settings.font), current.font),
                outline: toNumber(read(settings.outline), current.outline),
                wrap: toNumber(read(settings.wrap), current.wrap),
            }

            const scale = Math.min(1, maximumDimension / Math.max(width, height))
            const drawWidth = Math.max(1, Math.round(width * scale))
            const drawHeight = Math.max(1, Math.round(height * scale))
            const key = [current.content, current.font, current.outline, current.wrap, drawWidth, drawHeight].join('\0')

            if (context && key !== drawnKey) {
                drawnKey = key
                loadFont(current.font)
                drawText(context, current, drawWidth, drawHeight)
                markCanvasChanged(canvas)
            }

            return found
        },
    }
}
