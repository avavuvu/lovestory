import { isImage, type Image } from '../image'
import type { Argument, Capture, Feedback, Media, Operation, Parameter, Pixelate, Scalar, Text } from '../operation'
import { definitions, type Definition } from '../steps'
import { getChildren, hasFreePrevious } from '../tree'
import type { BufferDescription, Graph, Inspection, MediaInput, Pass, Target, Uniform } from './graph'
import { generatePass, type Declared, type Resources } from './pass'

const isComponents = (argument: Argument): argument is ReadonlyArray<Parameter> => Array.isArray(argument)

const readDefaultValue = (definition: Definition | undefined, index: number, encode: (value: unknown) => number) => {
    if (definition?.hasColorChannels) {
        return index === 3 ? 1 : 0
    }

    const fallback = definition?.parameters[index]?.default ?? definition?.neutral?.[index]

    if (fallback === undefined) {
        return 0
    }

    return typeof fallback === 'number' ? fallback : encode(fallback)
}

const findScope = (root: Operation, target: Operation): Feedback | undefined => {
    const visited = new Map<Operation, Set<Feedback | undefined>>()

    const search = (operation: Operation, scope: Feedback | undefined): Feedback | undefined => {
        if (operation === target) {
            return scope
        }

        let scopes = visited.get(operation)

        if (scopes === undefined) {
            scopes = new Set()
            visited.set(operation, scopes)
        } else if (scopes.has(scope)) {
            return undefined
        }

        scopes.add(scope)
        const childScope = operation.kind === 'feedback' ? operation : scope

        for (const child of getChildren(operation)) {
            const found = search(child, childScope)

            if (found !== undefined) {
                return found
            }
        }

        return undefined
    }

    return search(root, undefined)
}

const findReadNames = (roots: ReadonlyArray<Operation>, imagesByName: ReadonlyMap<string, Image>) => {
    const names = new Set<string>()
    const seen = new Set<Operation>()

    const visit = (operation: Operation) => {
        if (seen.has(operation)) {
            return
        }

        seen.add(operation)

        if (operation.kind === 'previous' && operation.imageName !== undefined && !names.has(operation.imageName)) {
            names.add(operation.imageName)
            const named = imagesByName.get(operation.imageName)

            if (named) {
                visit(named.operation)
            }
        }

        getChildren(operation).forEach(visit)
    }

    roots.forEach(visit)
    return names
}

export const generateGraph = (screen: Image | undefined, previews: ReadonlyArray<Image>, imagesByName: ReadonlyMap<string, Image>, loopNames: ReadonlyMap<Operation, string> = new Map()): Graph => {
    const uniforms: Array<Uniform> = []
    const uniformIndexes = new Map<Operation, ReadonlyArray<Declared>>()
    const buffers = new Map<Feedback | Capture | Pixelate, number>()
    const bufferDescriptions: Array<BufferDescription> = []
    const feedbackNames = new Map<Operation, string>(loopNames)
    const keyCounts = new Map<string, number>()
    const namedLoops = new Map<string, Feedback>()
    const media: Array<MediaInput> = []
    const mediaIndexes = new Map<string, number>()
    const textKeys = new Map<Text, string>()
    const passes: Array<Pass> = []
    let inspection: Inspection | undefined
    let isCollectingScreen = false
    const roots = [screen, ...previews].filter((image) => image !== undefined).map((image) => image.operation)

    for (const [name, image] of imagesByName) {
        if (image.operation.kind === 'feedback') {
            feedbackNames.set(image.operation, name)
        }
    }

    const loopInputs = new Map(Array.from(findReadNames(roots, imagesByName)).flatMap((name): Array<[Operation, string]> => {
        const named = imagesByName.get(name)
        return named && named.operation.kind !== 'feedback' ? [[named.operation, name]] : []
    }))

    const createKey = (prefix: string) => {
        const count = keyCounts.get(prefix) ?? 0
        keyCounts.set(prefix, count + 1)
        return `${prefix}:${count}`
    }

    const getTextKey = (operation: Text) => {
        const key = textKeys.get(operation) ?? createKey('text')
        textKeys.set(operation, key)
        return key
    }

    const getFeedbackKey = (feedback: Feedback) => {
        const name = feedbackNames.get(feedback)
        return name === undefined ? createKey('feedback') : `feedback:${name}`
    }

    const getCaptureKey = (scope: Feedback | undefined) => createKey(`capture:${scope === undefined ? 'screen' : (feedbackNames.get(scope) ?? 'anonymous')}`)

    const addPass = (root: Operation, owner: Feedback | undefined, target: Target) => {
        passes.push(generatePass(root, owner, target, resources))
    }

    const declareScalarUniform = (value: Scalar, defaultValue: number) => {
        const index = uniforms.length
        uniforms.push({ name: `parameter${index}`, value, defaultValue, encode: Number })
        return index
    }

    const resources: Resources = {
        declareUniforms: (step) => {
            const existing = uniformIndexes.get(step)

            if (existing) {
                return existing
            }

            const definition = step.kind === 'select' ? undefined : definitions[step.name]
            const encode = definition?.encode ?? Number

            const declareComponent = (value: Parameter, index: number) => {
                if (isImage(value)) {
                    return value
                }

                if (typeof value === 'function') {
                    throw new Error(`${step.kind === 'select' ? 'select' : step.name} was given a function, add ()`)
                }

                const uniformIndex = uniforms.length
                const defaultValue = readDefaultValue(definition, index, encode)
                const channel = definition?.hasColorChannels ? { colorChannel: index } : {}
                const onset = definition?.isOnset ? { isOnset: true } : {}
                uniforms.push({ name: `parameter${uniformIndex}`, value, defaultValue, encode, ...channel, ...onset })
                return uniformIndex
            }

            const declared = step.parameters.map((argument, index) => isComponents(argument) ? argument.map(declareComponent) : declareComponent(argument, index))

            uniformIndexes.set(step, declared)
            return declared
        },
        getMedia: (operation: Media | Text) => {
            const key = operation.kind === 'text' ? getTextKey(operation) : operation.name + ':' + operation.source
            const existing = mediaIndexes.get(key)

            if (existing !== undefined) {
                return existing
            }

            const index = media.length
            media.push(operation.kind === 'text' ? { key, name: 'text', settings: operation.settings } : { key, name: operation.name, source: operation.source })
            mediaIndexes.set(key, index)
            return index
        },
        getBuffer: (feedback) => {
            const existing = buffers.get(feedback)

            if (existing !== undefined) {
                return existing
            }

            const index = buffers.size
            buffers.set(feedback, index)
            bufferDescriptions.push({ key: getFeedbackKey(feedback) })
            addPass(feedback.input, feedback, { kind: 'buffer', index })
            return index
        },
        getCaptureBuffer: (capture, scope) => {
            const existing = buffers.get(capture)

            if (existing !== undefined) {
                return existing
            }

            const index = buffers.size
            buffers.set(capture, index)
            bufferDescriptions.push({ key: getCaptureKey(scope) })
            addPass(capture, scope, { kind: 'buffer', index })
            return index
        },
        getPixelateBuffer: (pixelate, scope) => {
            const existing = buffers.get(pixelate)

            if (existing !== undefined) {
                if (isCollectingScreen && pixelate.isInspected) {
                    inspection = { buffer: existing, hasAlpha: pixelate.hasAlpha }
                }

                return existing
            }

            const index = buffers.size
            const widthUniform = declareScalarUniform(pixelate.width, 8)
            const heightUniform = declareScalarUniform(pixelate.height, 8)
            const key = createKey('pixelate')
            buffers.set(pixelate, index)
            bufferDescriptions.push({ key, size: { widthUniform, heightUniform }, isNearest: true })

            if (isCollectingScreen && pixelate.isInspected) {
                inspection = { buffer: index, hasAlpha: pixelate.hasAlpha }
            }

            addPass(pixelate.input, scope, { kind: 'buffer', index })
            return index
        },
        getNamedLoop: (name) => {
            const existing = namedLoops.get(name)

            if (existing) {
                return existing
            }

            const named = imagesByName.get(name)

            if (named === undefined) {
                throw new Error(`${name} is not defined`)
            }

            const loop: Feedback = named.operation.kind === 'feedback' ? named.operation : { kind: 'feedback', input: named.operation }
            feedbackNames.set(loop, name)
            namedLoops.set(name, loop)
            return loop
        },
        findNamedLoop: (operation) => {
            const name = loopInputs.get(operation)
            return name === undefined ? undefined : resources.getNamedLoop(name)
        },
    }

    const getPreviewScope = (operation: Operation): Feedback | undefined => {
        if (!hasFreePrevious(operation)) {
            return undefined
        }

        for (const root of roots) {
            const scope = findScope(root, operation)

            if (scope !== undefined) {
                return scope
            }
        }

        return { kind: 'feedback', input: operation }
    }

    if (screen) {
        isCollectingScreen = true
        addPass(screen.operation, undefined, { kind: 'screen' })
        isCollectingScreen = false
    }

    for (const [index, preview] of previews.entries()) {
        addPass(preview.operation, getPreviewScope(preview.operation), { kind: 'preview', index })
    }

    return { uniforms, passes, bufferCount: buffers.size, buffers: bufferDescriptions, inspection, media }
}
