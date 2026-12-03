import type { OperationName } from '../operation'
import type { BufferInput, Frame, Pass, Target } from './graph'
import { definitions } from '../steps'
import { helpers, type Helper } from './helpers'

export const baseCoordinate = 'coordinate'

const getIndex = <Key>(indexes: Map<Key, number>, key: Key) => {
    const index = indexes.get(key) ?? indexes.size
    indexes.set(key, index)
    return index
}

export const createShader = () => {
    const functions = new Set<OperationName>()
    const usedHelpers = new Set<Helper>()
    const uniformIndexes = new Map<number, number>()
    const inputs = new Map<string, BufferInput>()
    const mediaIndexes = new Map<number, number>()
    const statements: Array<string> = []

    const addStatement = (statement: string) => {
        statements.push(statement)
    }

    const variablePrefixes = { float: 'amount', vec2: 'coordinate', vec4: 'color' }

    const declareVariable = (type: 'float' | 'vec2' | 'vec4', expression: string) => {
        const name = variablePrefixes[type] + statements.length
        statements.push(`${type} ${name} = ${expression};`)
        return name
    }

    const declareResult = () => {
        const name = 'color' + statements.length
        statements.push(`vec4 ${name};`)
        return name
    }

    const useUniform = (graphIndex: number) => 'parameter' + getIndex(uniformIndexes, graphIndex)

    const useHelper = (helper: Helper) => {
        usedHelpers.add(helper)
    }

    const useFunction = (name: OperationName) => {
        functions.add(name)

        for (const helper of definitions[name].helpers ?? []) {
            usedHelpers.add(helper)
        }
    }

    const bindInput = (buffer: number, frame: Frame) => {
        const key = `${buffer}:${frame}`
        const input = inputs.get(key) ?? { name: 'buffer' + inputs.size, buffer, frame }
        inputs.set(key, input)
        return input.name
    }

    const bindMedia = (graphIndex: number) => getIndex(mediaIndexes, graphIndex)

    const sampleBuffer = (buffer: number, frame: Frame, coordinate: string) => {
        const name = bindInput(buffer, frame)
        usedHelpers.add('sampleFeedback')
        return declareVariable('vec4', `sampleFeedback(${name}, bufferResolution, ${coordinate})`)
    }

    const samplePixels = (buffer: number, coordinate: string) => {
        const name = bindInput(buffer, 'current')
        usedHelpers.add('sampleTexture')
        return declareVariable('vec4', `sampleTexture(${name}, areaSize, ${coordinate})`)
    }

    const sampleText = (index: number, coordinate: string) => {
        const localIndex = bindMedia(index)
        usedHelpers.add('sampleText')
        const glyph = declareVariable('vec4', `sampleText(media${localIndex}, media${localIndex}Size, ${coordinate}, 1.0)`)
        const outline = declareVariable('vec4', `sampleText(media${localIndex}, media${localIndex}Size, ${coordinate}, 0.0)`)
        return { glyph, outline }
    }

    const sampleMedia = (index: number, coordinate: string) => {
        const localIndex = bindMedia(index)
        usedHelpers.add('sampleTexture')
        return declareVariable('vec4', `sampleTexture(media${localIndex}, media${localIndex}Size, ${coordinate})`)
    }

    const buildPass = (output: string, target: Target): Pass => {
        const uniforms = Array.from(uniformIndexes.keys())
        const media = Array.from(mediaIndexes.keys())
        const sanitized = `mix(mix(${output}, vec4(0.0), isnan(${output})), vec4(0.0), isinf(${output}))`

        const sections = [
            [
                '#version 300 es',
                'precision highp float;',
                'const float TAU = 6.283185307179586;',
            ],
            [
                'uniform vec2 areaSize;',
                'uniform vec2 origin;',
                'uniform float time;',
                'uniform float previousTime;',
                'uniform float cps;',
                'uniform float isFirstFrame;',
                'uniform vec2 bufferResolution;',
                ...uniforms.map((_, index) => `uniform float parameter${index};`),
                ...Array.from(inputs.values(), (input) => `uniform sampler2D ${input.name};`),
                ...media.flatMap((_, index) => [`uniform sampler2D media${index};`, `uniform vec2 media${index}Size;`]),
                'out vec4 fragmentColor;',
            ],
            ...Array.from(usedHelpers, (helper) => [helpers[helper].trim()]),
            ...Array.from(functions, (name) => [definitions[name].glsl.trim()]),
            [
                'void main() {',
                '    vec2 ' + baseCoordinate + ' = (gl_FragCoord.xy - origin - 0.5 * areaSize) / min(areaSize.x, areaSize.y) + 0.5;',
                ...statements.map((statement) => `    ${statement}`),
                '    vec4 safeOutput = ' + sanitized + ';',
                '    fragmentColor = ' + (target.kind === 'buffer' ? 'clamp(safeOutput, -65504.0, 65504.0)' : 'vec4(safeOutput.rgb * safeOutput.a, 1.0)') + ';',
                '}',
            ],
        ]

        const source = sections.map((lines) => lines.join('\n')).join('\n\n')

        return { source, target, uniforms, inputs: Array.from(inputs.values()), media }
    }

    return { addStatement, declareVariable, declareResult, useUniform, useHelper, useFunction, sampleBuffer, samplePixels, sampleMedia, sampleText, buildPass }
}
