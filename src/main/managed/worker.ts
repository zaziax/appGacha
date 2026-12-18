import { compileProject, type CompileInput } from './compiler'

process.once('message', async (input: CompileInput) => {
  // Keep the IPC pipe alive until the parent receives the entire bundle and stops us.
  // Exiting immediately after send can drop the tail of a large message.
  process.channel?.ref()
  try {
    process.send!({ result: await compileProject(input) })
  } catch (error) {
    process.send!({ error: error instanceof Error ? error.message.slice(0, 2000) : 'Cannot build backend' })
  }
})
