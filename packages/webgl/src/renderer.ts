import type { BufferDescription, BufferInput, Graph, Inspection, Pass, Target } from '@lovestory/core'
import { clearFeedbackBuffer, createFeedbackBuffer, deleteFeedbackBuffer, resizeFeedbackBuffer, type FeedbackBuffer } from './buffer'
import { createEmptyTexture, createMediaTexture, deleteMediaTexture, getCurrentTexture, stopWatchingFrames, updateMediaTexture, type MediaElement, type MediaTexture } from './media'
import { createVertexShader, deleteProgram, finishProgram, getParallelCompileExtension, isProgramSettled, startProgram, type ProgramEntry } from './program'

interface ParameterBinding {
    index: number
    location: WebGLUniformLocation
}

interface CompiledPass {
    program: WebGLProgram
    target: Target
    inputs: ReadonlyArray<BufferInput>
    areaSizeLocation: WebGLUniformLocation | null
    timeLocation: WebGLUniformLocation | null
    previousTimeLocation: WebGLUniformLocation | null
    cpsLocation: WebGLUniformLocation | null
    isFirstFrameLocation: WebGLUniformLocation | null
    originLocation: WebGLUniformLocation | null
    bufferResolutionLocation: WebGLUniformLocation | null
    parameters: ReadonlyArray<ParameterBinding>
    media: ReadonlyArray<number>
    mediaSizeLocations: ReadonlyArray<WebGLUniformLocation | null>
}

interface GraphRecord {
    generation: number
    entries: ReadonlyArray<ProgramEntry>
    passes: ReadonlyArray<CompiledPass> | undefined
}

interface BufferSlot {
    buffer: FeedbackBuffer
    width: number
    height: number
    isNearest: boolean
}

export interface PixelInspection {
    width: number
    height: number
    pixels: Uint8Array
    hasAlpha: boolean
}

export interface CompiledGraph {
    readonly graph: Graph
}

export interface Renderer {
    compile: (graph: Graph) => CompiledGraph
    isReady: (graph: CompiledGraph) => boolean
    syncSize: () => { width: number, height: number }
    draw: (graph: CompiledGraph, values: ReadonlyArray<number>, time: number, cps: number, previews: ReadonlyArray<HTMLElement>, media: ReadonlyArray<MediaElement>) => PixelInspection | undefined
    clear: () => void
    setScale: (scale: number) => void
    release: (element: MediaElement) => void
    destroy: () => void
}

const maximumInspectionSize = 32
const maximumPrograms = 64
const inspectionInterval = 100

export const createRenderer = (canvas: HTMLCanvasElement): Renderer => {
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false })

    if (!gl) {
        throw new Error('WebGL 2 is not available')
    }

    let parallelExtension = getParallelCompileExtension(gl)
    let vertexShader = createVertexShader(gl)
    let emptyTexture = createEmptyTexture(gl)
    let maximumTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number
    const programs = new Map<string, ProgramEntry>()
    const buffersByKey = new Map<string, BufferSlot>()
    const activeBuffers: Array<BufferSlot> = []
    const mediaTextures = new Map<MediaElement, MediaTexture>()
    const records = new WeakMap<CompiledGraph, GraphRecord>()
    let generation = 0
    let writeIndex = 0
    let drawnGraph: CompiledGraph | undefined
    let previousTime = 0
    let wasResized = false
    let isContextLost = false
    let isDestroyed = false
    let lastInspection: PixelInspection | undefined
    let lastInspectionTime = -Infinity

    const isUnavailable = () => isDestroyed || isContextLost

    const getProgram = (source: string) => {
        const existing = programs.get(source)
        programs.delete(source)
        const entry = existing ?? startProgram(gl, vertexShader, source)
        programs.set(source, entry)
        return entry
    }

    const finishEntry = (source: string, entry: ProgramEntry) => {
        try {
            return finishProgram(gl, entry)
        } catch (error) {
            deleteProgram(gl, entry)
            programs.delete(source)
            throw error
        }
    }

    const evictPrograms = (kept: ReadonlyArray<ProgramEntry>) => {
        for (const [source, entry] of programs) {
            if (programs.size <= maximumPrograms) {
                return
            }

            if (!kept.includes(entry)) {
                deleteProgram(gl, entry)
                programs.delete(source)
            }
        }
    }

    const buildCompiledPass = (pass: Pass, program: WebGLProgram): CompiledPass => {
        const getLocation = (name: string) => gl.getUniformLocation(program, name)
        const parameters = pass.uniforms.flatMap((index, localIndex) => {
            const location = getLocation(`parameter${localIndex}`)
            return location === null ? [] : [{ index, location }]
        })

        gl.useProgram(program)

        for (const [unit, input] of pass.inputs.entries()) {
            gl.uniform1i(getLocation(input.name), unit)
        }

        for (const position of pass.media.keys()) {
            gl.uniform1i(getLocation(`media${position}`), pass.inputs.length + position)
        }

        return {
            program,
            target: pass.target,
            inputs: pass.inputs,
            areaSizeLocation: getLocation('areaSize'),
            timeLocation: getLocation('time'),
            previousTimeLocation: getLocation('previousTime'),
            cpsLocation: getLocation('cps'),
            isFirstFrameLocation: getLocation('isFirstFrame'),
            originLocation: getLocation('origin'),
            bufferResolutionLocation: getLocation('bufferResolution'),
            parameters,
            media: pass.media,
            mediaSizeLocations: pass.media.map((_index, position) => getLocation(`media${position}Size`)),
        }
    }

    const prepareRecord = (compiled: CompiledGraph) => {
        const record = records.get(compiled)!

        if (record.generation !== generation || record.entries.some((entry) => entry.isDeleted)) {
            record.generation = generation
            record.entries = compiled.graph.passes.map((pass) => getProgram(pass.source))
            record.passes = undefined
        }

        return record
    }

    const finishRecord = (compiled: CompiledGraph) => {
        const record = prepareRecord(compiled)

        record.passes ??= compiled.graph.passes.map((pass, index) => buildCompiledPass(pass, finishEntry(pass.source, record.entries[index])))
        return record
    }

    let size = { width: Math.max(1, canvas.width), height: Math.max(1, canvas.height) }
    let bounds = { width: canvas.clientWidth, height: canvas.clientHeight }
    let scale = 1

    const measure = () => {
        if (bounds.width <= 0 || bounds.height <= 0) {
            return
        }

        size = {
            width: Math.min(maximumTextureSize, Math.max(1, Math.round(bounds.width * scale))),
            height: Math.min(maximumTextureSize, Math.max(1, Math.round(bounds.height * scale))),
        }
    }

    measure()

    const observer = new ResizeObserver((entries) => {
        const entry = entries[0]

        if (!entry) {
            return
        }

        bounds = { width: entry.contentRect.width, height: entry.contentRect.height }
        measure()
    })

    observer.observe(canvas)

    const handleContextLost = (event: Event) => {
        event.preventDefault()
        isContextLost = true
    }

    const handleContextRestored = () => {
        if (isDestroyed) {
            return
        }

        isContextLost = false
        generation += 1
        programs.clear()
        buffersByKey.clear()
        activeBuffers.length = 0

        for (const element of mediaTextures.keys()) {
            stopWatchingFrames(element)
        }

        mediaTextures.clear()
        drawnGraph = undefined
        lastInspection = undefined
        wasResized = true
        parallelExtension = getParallelCompileExtension(gl)
        maximumTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number
        vertexShader = createVertexShader(gl)
        emptyTexture = createEmptyTexture(gl)
    }

    canvas.addEventListener('webglcontextlost', handleContextLost)
    canvas.addEventListener('webglcontextrestored', handleContextRestored)

    const clampDimension = (value: number) => {
        if (!Number.isFinite(value)) {
            return 1
        }

        return Math.min(maximumTextureSize, Math.max(1, Math.round(value)))
    }

    const resizeCanvas = () => {
        const { width, height } = size

        if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width
            canvas.height = height
            wasResized = true
        }

        return size
    }

    const syncBuffers = (descriptions: ReadonlyArray<BufferDescription>, values: ReadonlyArray<number>) => {
        const usedKeys = new Set(descriptions.map((description) => description.key))

        for (const [key, slot] of buffersByKey) {
            if (!usedKeys.has(key)) {
                deleteFeedbackBuffer(gl, slot.buffer)
                buffersByKey.delete(key)
            }
        }

        activeBuffers.length = 0

        for (const description of descriptions) {
            const width = description.size ? clampDimension(values[description.size.widthUniform]) : canvas.width
            const height = description.size ? clampDimension(values[description.size.heightUniform]) : canvas.height
            const isNearest = Boolean(description.isNearest)
            let slot = buffersByKey.get(description.key)

            if (slot && slot.isNearest !== isNearest) {
                deleteFeedbackBuffer(gl, slot.buffer)
                slot = undefined
            }

            if (!slot) {
                slot = { buffer: createFeedbackBuffer(gl, width, height, isNearest), width, height, isNearest }
                buffersByKey.set(description.key, slot)
            } else if (slot.width !== width || slot.height !== height) {
                resizeFeedbackBuffer(gl, slot.buffer, width, height, isNearest)
                slot.width = width
                slot.height = height
            }

            activeBuffers.push(slot)
        }
    }

    const getTexture = (input: BufferInput) => {
        const index = input.frame === 'current' ? writeIndex : 1 - writeIndex
        return activeBuffers[input.buffer].buffer.textures[index]
    }

    const updateMedia = (element: MediaElement) => {
        let media = mediaTextures.get(element)

        if (!media) {
            media = createMediaTexture(gl)
            mediaTextures.set(element, media)
        }

        return updateMediaTexture(gl, media, element) ? media : undefined
    }

    const clearScreen = () => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        gl.viewport(0, 0, canvas.width, canvas.height)
        gl.clearColor(0, 0, 0, 1)
        gl.clear(gl.COLOR_BUFFER_BIT)
    }

    const getArea = (target: Target, previews: ReadonlyArray<HTMLElement>, canvasBounds: DOMRect | undefined) => {
        if (target.kind === 'buffer') {
            const slot = activeBuffers[target.index]
            return { x: 0, y: 0, width: slot.width, height: slot.height }
        }

        if (target.kind !== 'preview') {
            return { x: 0, y: 0, width: canvas.width, height: canvas.height }
        }

        const element = previews[target.index]

        if (!element || !element.isConnected || !canvasBounds || canvasBounds.width <= 0 || canvasBounds.height <= 0) {
            return undefined
        }

        const rectangle = element.getBoundingClientRect()
        const scaleX = canvas.width / canvasBounds.width
        const scaleY = canvas.height / canvasBounds.height
        const area = {
            x: Math.round((rectangle.left - canvasBounds.left) * scaleX),
            y: Math.round((canvasBounds.bottom - rectangle.bottom) * scaleY),
            width: Math.round(rectangle.width * scaleX),
            height: Math.round(rectangle.height * scaleY),
        }
        const isVisible = area.width > 0 && area.height > 0 && area.x < canvas.width && area.y < canvas.height && area.x + area.width > 0 && area.y + area.height > 0

        return isVisible ? area : undefined
    }

    const readInspection = (inspection: Inspection | undefined, isNewGraph: boolean, now: number) => {
        const slot = inspection && activeBuffers[inspection.buffer]

        if (!inspection || !slot || slot.width > maximumInspectionSize || slot.height > maximumInspectionSize) {
            lastInspection = undefined
            return undefined
        }

        const isSameSize = lastInspection?.width === slot.width && lastInspection.height === slot.height && lastInspection.hasAlpha === inspection.hasAlpha

        if (!isNewGraph && isSameSize && now - lastInspectionTime < inspectionInterval) {
            return lastInspection
        }

        const pixels = new Uint8Array(slot.width * slot.height * 4)
        gl.bindFramebuffer(gl.FRAMEBUFFER, slot.buffer.framebuffers[writeIndex])
        gl.readPixels(0, 0, slot.width, slot.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
        gl.bindFramebuffer(gl.FRAMEBUFFER, null)

        lastInspection = { width: slot.width, height: slot.height, pixels, hasAlpha: inspection.hasAlpha }
        lastInspectionTime = now
        return lastInspection
    }

    return {
        compile: (graph) => {
            const compiled: CompiledGraph = { graph }
            records.set(compiled, { generation: -1, entries: [], passes: undefined })

            if (!isUnavailable()) {
                prepareRecord(compiled)
            }

            return compiled
        },
        isReady: (compiled) => {
            if (isUnavailable()) {
                return false
            }

            const record = prepareRecord(compiled)

            if (!record.entries.every((entry) => isProgramSettled(gl, entry, parallelExtension))) {
                return false
            }

            finishRecord(compiled)
            return true
        },
        syncSize: () => isUnavailable() ? size : resizeCanvas(),
        draw: (compiled, values, time, cps, previews, media) => {
            if (isUnavailable()) {
                return undefined
            }

            const { graph } = compiled
            const record = finishRecord(compiled)
            const isNewGraph = compiled !== drawnGraph

            if (isNewGraph) {
                evictPrograms(record.entries)
            }

            resizeCanvas()
            syncBuffers(graph.buffers, values)
            const isFirstFrame = isNewGraph || wasResized
            const lastTime = isFirstFrame ? time : previousTime
            const readyMedia = media.map(updateMedia)
            const passes = record.passes ?? []
            const canvasBounds = passes.some((pass) => pass.target.kind === 'preview') ? canvas.getBoundingClientRect() : undefined

            if (!passes.some((pass) => pass.target.kind === 'screen')) {
                clearScreen()
            }

            for (const pass of passes) {
                const { target } = pass
                const area = getArea(target, previews, canvasBounds)

                if (!area) {
                    continue
                }

                const slot = target.kind === 'buffer' ? activeBuffers[target.index] : undefined

                gl.bindFramebuffer(gl.FRAMEBUFFER, slot ? slot.buffer.framebuffers[writeIndex] : null)
                gl.viewport(area.x, area.y, area.width, area.height)
                gl.useProgram(pass.program)
                gl.uniform2f(pass.areaSizeLocation, area.width, area.height)
                gl.uniform2f(pass.originLocation, area.x, area.y)
                gl.uniform2f(pass.bufferResolutionLocation, canvas.width, canvas.height)
                gl.uniform1f(pass.timeLocation, time)
                gl.uniform1f(pass.previousTimeLocation, lastTime)
                gl.uniform1f(pass.cpsLocation, cps)
                gl.uniform1f(pass.isFirstFrameLocation, isFirstFrame ? 1 : 0)

                for (const binding of pass.parameters) {
                    gl.uniform1f(binding.location, values[binding.index])
                }

                for (const [unit, input] of pass.inputs.entries()) {
                    gl.activeTexture(gl.TEXTURE0 + unit)
                    gl.bindTexture(gl.TEXTURE_2D, getTexture(input))
                }

                for (const [position, index] of pass.media.entries()) {
                    const ready = readyMedia[index]

                    gl.activeTexture(gl.TEXTURE0 + pass.inputs.length + position)
                    gl.bindTexture(gl.TEXTURE_2D, ready ? getCurrentTexture(ready) : emptyTexture)
                    gl.uniform2f(pass.mediaSizeLocations[position], ready?.width ?? 1, ready?.height ?? 1)
                }

                gl.drawArrays(gl.TRIANGLES, 0, 3)
            }

            gl.bindFramebuffer(gl.FRAMEBUFFER, null)
            const inspection = readInspection(graph.inspection, isNewGraph, performance.now())
            writeIndex = 1 - writeIndex
            drawnGraph = compiled
            previousTime = time
            wasResized = false
            return inspection
        },
        clear: () => {
            if (isUnavailable()) {
                return
            }

            for (const slot of buffersByKey.values()) {
                clearFeedbackBuffer(gl, slot.buffer)
            }

            clearScreen()
            drawnGraph = undefined
            lastInspection = undefined
        },
        setScale: (next) => {
            if (Number.isFinite(next) && next > 0) {
                scale = next
                measure()
            }
        },
        release: (element) => {
            stopWatchingFrames(element)
            const media = mediaTextures.get(element)

            if (media && !isUnavailable()) {
                deleteMediaTexture(gl, media)
            }

            mediaTextures.delete(element)
        },
        destroy: () => {
            if (isDestroyed) {
                return
            }

            observer.disconnect()
            canvas.removeEventListener('webglcontextlost', handleContextLost)
            canvas.removeEventListener('webglcontextrestored', handleContextRestored)

            for (const element of mediaTextures.keys()) {
                stopWatchingFrames(element)
            }

            if (!isContextLost) {
                for (const entry of programs.values()) {
                    deleteProgram(gl, entry)
                }

                for (const slot of buffersByKey.values()) {
                    deleteFeedbackBuffer(gl, slot.buffer)
                }

                for (const media of mediaTextures.values()) {
                    deleteMediaTexture(gl, media)
                }

                gl.deleteTexture(emptyTexture)
                gl.deleteShader(vertexShader)
            }

            isDestroyed = true
            programs.clear()
            buffersByKey.clear()
            activeBuffers.length = 0
            mediaTextures.clear()
            drawnGraph = undefined
            lastInspection = undefined
        },
    }
}
