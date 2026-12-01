import type { Extension } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { joinRoom } from 'trystero'
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next'
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness'
import * as Y from 'yjs'

export interface CollaborationOptions {
    room: string
    name?: string
    initialCode: string
    onEvaluate: (code: string) => void
}

export interface Collaboration {
    extension: Extension
    evaluate: () => void
    destroy: () => void
}

interface AwarenessChange {
    added: Array<number>
    updated: Array<number>
    removed: Array<number>
}

interface PeerOrigin {
    peerId: string
}

const cursorColors: ReadonlyArray<string> = [
    '#e0325f',
    '#00968a',
    '#5c49e9',
    '#e64100',
    '#0040c0',
    '#00b368',
    '#c046c0',
    '#b8860b',
]

const remoteOrigin = Symbol('remote')
const seedDelay = 1200
const readyTimeout = 2500

const cursorTheme = EditorView.theme({
    '.cm-ySelectionInfo': {
        fontFamily: 'var(--font-mono)',
        fontSize: '0.65em',
        padding: '0 4px',
        opacity: '1',
    },
    '.cm-ySelectionInfo:empty': {
        display: 'none',
    },
})

const isPeerOrigin = (origin: unknown): origin is PeerOrigin => typeof origin === 'object' && origin !== null && 'peerId' in origin

const toBytes = (data: Uint8Array | ArrayBuffer) => data instanceof Uint8Array ? data : new Uint8Array(data)

export const createCollaboration = ({ room, name, initialCode, onEvaluate }: CollaborationOptions): Collaboration => {
    const document = new Y.Doc()
    const text = document.getText('code')
    const awareness = new Awareness(document)
    const color = cursorColors[document.clientID % cursorColors.length]

    awareness.setLocalStateField('user', {
        name: name ?? '',
        color,
        colorLight: `${color}33`,
    })

    const connection = joinRoom({ appId: 'lovestory-collab' }, room)
    const sync = connection.makeAction<Uint8Array>('sync')
    const cursor = connection.makeAction<Uint8Array>('cursor')
    const run = connection.makeAction<Uint8Array>('run')
    const peerClients = new Map<string, Set<number>>()
    let hasPeer = false
    let hasEvaluated = false
    let isDestroyed = false
    let seedTimer: ReturnType<typeof setTimeout> | undefined

    const clearSeed = () => {
        if (seedTimer !== undefined) {
            clearTimeout(seedTimer)
            seedTimer = undefined
        }
    }

    const sendBytes = (action: { send: (data: Uint8Array, options?: { target?: string }) => Promise<void> }, data: Uint8Array, target?: string) => {
        action.send(data, target === undefined ? undefined : { target }).catch(() => {})
    }

    document.on('update', (update: Uint8Array, origin: unknown) => {
        if (origin === remoteOrigin || isDestroyed) {
            return
        }

        sendBytes(sync, update)
    })

    awareness.on('update', ({ added, updated, removed }: AwarenessChange, origin: unknown) => {
        if (origin === remoteOrigin || isDestroyed) {
            return
        }

        if (isPeerOrigin(origin)) {
            const known = peerClients.get(origin.peerId) ?? new Set<number>()

            for (const client of [...added, ...updated]) {
                known.add(client)
            }

            for (const client of removed) {
                known.delete(client)
            }

            peerClients.set(origin.peerId, known)
            return
        }

        const changed = [...added, ...updated, ...removed]

        if (changed.length > 0) {
            sendBytes(cursor, encodeAwarenessUpdate(awareness, changed))
        }
    })

    sync.onMessage((data) => {
        if (isDestroyed) {
            return
        }

        hasPeer = true
        clearSeed()
        const wasEmpty = text.length === 0
        Y.applyUpdate(document, toBytes(data), remoteOrigin)

        if (wasEmpty && text.length > 0 && !hasEvaluated) {
            hasEvaluated = true
            onEvaluate(text.toString())
        }
    })

    cursor.onMessage((data, { peerId }) => {
        if (isDestroyed) {
            return
        }

        applyAwarenessUpdate(awareness, toBytes(data), { peerId })
    })

    run.onMessage((data) => {
        if (isDestroyed) {
            return
        }

        hasPeer = true
        clearSeed()
        Y.applyUpdate(document, toBytes(data), remoteOrigin)
        hasEvaluated = true
        onEvaluate(text.toString())
    })

    connection.onPeerJoin(({ peerId }) => {
        if (isDestroyed) {
            return
        }

        hasPeer = true
        clearSeed()

        if (text.length > 0) {
            sendBytes(sync, Y.encodeStateAsUpdate(document), peerId)
        }

        sendBytes(cursor, encodeAwarenessUpdate(awareness, [document.clientID]), peerId)
    })

    connection.onPeerLeave(({ peerId }) => {
        const clients = peerClients.get(peerId)

        if (!clients) {
            return
        }

        peerClients.delete(peerId)
        removeAwarenessStates(awareness, Array.from(clients), remoteOrigin)
    })

    const waitReady = Promise.race([
        connection.ready.catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, readyTimeout)),
    ])

    waitReady.then(() => {
        if (isDestroyed || hasPeer || text.length > 0) {
            return
        }

        seedTimer = setTimeout(() => {
            if (isDestroyed || hasPeer || text.length > 0 || initialCode === '') {
                return
            }

            text.insert(0, initialCode)
            hasEvaluated = true
            onEvaluate(initialCode)
        }, seedDelay)
    })

    const handleUnload = () => {
        removeAwarenessStates(awareness, [document.clientID], 'local')
    }

    window.addEventListener('beforeunload', handleUnload)

    return {
        extension: [
            yCollab(text, awareness),
            keymap.of(yUndoManagerKeymap),
            cursorTheme,
        ],
        evaluate: () => {
            if (isDestroyed) {
                return
            }

            hasEvaluated = true
            sendBytes(run, Y.encodeStateAsUpdate(document))
        },
        destroy: () => {
            if (isDestroyed) {
                return
            }

            isDestroyed = true
            clearSeed()
            window.removeEventListener('beforeunload', handleUnload)
            removeAwarenessStates(awareness, [document.clientID], 'local')
            connection.leave().catch(() => {})
            awareness.destroy()
            document.destroy()
        },
    }
}
