import { Image, isImage } from './image'
import type { Argument, Operation } from './operation'

export const getParameterOperations = (parameters: ReadonlyArray<Argument>) => parameters.flat().filter(isImage).map((image) => image.operation)

export const getChildren = (operation: Operation): ReadonlyArray<Operation> => {
    switch (operation.kind) {
        case 'previous':
        case 'media': {
            return []
        }
        case 'feedback':
        case 'swizzle':
        case 'pixelate': {
            return [operation.input]
        }
        case 'text': {
            return [operation.fill, operation.stroke]
        }
        case 'source': {
            return getParameterOperations(operation.parameters)
        }
        case 'coordinate':
        case 'color': {
            return [operation.input, ...getParameterOperations(operation.parameters)]
        }
        case 'combine': {
            return [operation.input, operation.other, ...getParameterOperations(operation.parameters)]
        }
        case 'capture': {
            return [operation.input, operation.gate]
        }
        case 'select': {
            return [...operation.options, ...getParameterOperations(operation.parameters)]
        }
    }
}

const someInTree = (root: Operation, test: (operation: Operation) => boolean | undefined) => {
    const visited = new Set<Operation>()

    const search = (operation: Operation): boolean => {
        if (visited.has(operation)) {
            return false
        }

        visited.add(operation)
        return test(operation) ?? getChildren(operation).some(search)
    }

    return search(root)
}

export const hasFreePrevious = (operation: Operation) => someInTree(operation, (current) => {
    if (current.kind === 'feedback') {
        return false
    }

    return current.kind === 'previous' && current.imageName === undefined ? true : undefined
})

export const closeLoop = (image: Image) => {
    return hasFreePrevious(image.operation) ? new Image({ kind: 'feedback', input: image.operation }) : image
}

const usesPrevious = (operation: Operation) => someInTree(operation, (current) => current.kind === 'previous' || undefined)

const canShowImage = (operation: Operation, imagesByName: ReadonlyMap<string, Image>, visiting: ReadonlySet<string>, cache = new Map<Operation, boolean>()): boolean => {
    const cached = cache.get(operation)

    if (cached !== undefined) {
        return cached
    }

    let result: boolean

    switch (operation.kind) {
        case 'source': {
            result = operation.name !== 'empty'
            break
        }
        case 'media':
        case 'text': {
            result = true
            break
        }
        case 'previous': {
            const named = operation.imageName === undefined || visiting.has(operation.imageName) ? undefined : imagesByName.get(operation.imageName)
            result = named !== undefined && canShowImage(named.operation, imagesByName, new Set([...visiting, operation.imageName ?? '']))
            break
        }
        case 'combine': {
            result = canShowImage(operation.input, imagesByName, visiting, cache) || canShowImage(operation.other, imagesByName, visiting, cache)
            break
        }
        case 'select': {
            result = operation.options.some((option) => canShowImage(option, imagesByName, visiting, cache))
            break
        }
        case 'color':
        case 'coordinate':
        case 'swizzle':
        case 'feedback':
        case 'capture':
        case 'pixelate': {
            result = canShowImage(operation.input, imagesByName, visiting, cache)
            break
        }
    }

    cache.set(operation, result)
    return result
}

export const isEmptyLoop = (image: Image, imagesByName: ReadonlyMap<string, Image>, name?: string) => {
    return usesPrevious(image.operation) && !canShowImage(image.operation, imagesByName, new Set(name === undefined ? [] : [name]))
}
