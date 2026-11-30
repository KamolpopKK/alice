/** Authorization payloads emitted by the standalone demo helpers. */
export interface StageBinding {
  stage: 'sample' | 'production'
  source: { hash: string }
  inputHash: string
  review: { artifactHash?: string }
}

export interface FeedbackBinding {
  stage: 'feedback'
  source: { hash: string }
  videoHash: string
  planHash: string
  approvedIds: string[]
}
