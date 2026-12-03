import { indexName } from '$lib/docs/reference'
import { listPathNames, loadDocument } from '$lib/server/reference'

export const entries = () => listPathNames('lovestory').filter((name) => name !== indexName).map((page) => ({ page }))

export const load = ({ params }) => loadDocument('lovestory', params.page)
