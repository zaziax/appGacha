// This is the only ESM-only dependency boundary. The desktop build bundles this
// entry into a small CommonJS module without loading Pi providers or user config.
export { runAgentLoop } from '@earendil-works/pi-agent-core'
export { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
