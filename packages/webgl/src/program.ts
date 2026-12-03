export interface ParallelCompileExtension {
    readonly COMPLETION_STATUS_KHR: GLenum
}

export interface ProgramEntry {
    program: WebGLProgram
    shader: WebGLShader | undefined
    isDeleted: boolean
}

const vertexSource = [
    '#version 300 es',
    'void main() {',
    '    gl_Position = vec4(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 0.0, 1.0);',
    '}',
].join('\n')

export const getParallelCompileExtension = (gl: WebGL2RenderingContext) => gl.getExtension('KHR_parallel_shader_compile') as ParallelCompileExtension | null

export const createVertexShader = (gl: WebGL2RenderingContext) => {
    const shader = gl.createShader(gl.VERTEX_SHADER)!
    gl.shaderSource(shader, vertexSource)
    gl.compileShader(shader)
    return shader
}

export const startProgram = (gl: WebGL2RenderingContext, vertexShader: WebGLShader, fragmentSource: string): ProgramEntry => {
    const shader = gl.createShader(gl.FRAGMENT_SHADER)!
    gl.shaderSource(shader, fragmentSource)
    gl.compileShader(shader)

    const program = gl.createProgram()!
    gl.attachShader(program, vertexShader)
    gl.attachShader(program, shader)
    gl.linkProgram(program)

    return { program, shader, isDeleted: false }
}

export const isProgramSettled = (gl: WebGL2RenderingContext, entry: ProgramEntry, extension: ParallelCompileExtension | null) => {
    return entry.shader === undefined || extension === null || gl.getProgramParameter(entry.program, extension.COMPLETION_STATUS_KHR) === true
}

export const finishProgram = (gl: WebGL2RenderingContext, entry: ProgramEntry) => {
    const { program, shader } = entry

    if (shader === undefined) {
        return program
    }

    if (gl.getProgramParameter(program, gl.LINK_STATUS) !== true) {
        const isCompiled = gl.getShaderParameter(shader, gl.COMPILE_STATUS) === true
        throw new Error((isCompiled ? gl.getProgramInfoLog(program) : gl.getShaderInfoLog(shader)) || 'program link failed')
    }

    gl.detachShader(program, shader)
    gl.deleteShader(shader)
    entry.shader = undefined
    return program
}

export const deleteProgram = (gl: WebGL2RenderingContext, entry: ProgramEntry) => {
    if (entry.shader !== undefined) {
        gl.deleteShader(entry.shader)
    }

    gl.deleteProgram(entry.program)
    entry.isDeleted = true
}
