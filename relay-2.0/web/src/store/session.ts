import { create } from 'zustand'
import type { Action, Observation } from '../bindings'
import { RelayClient } from '../transport/client'

export type ConnStatus = 'idle' | 'connecting' | 'online' | 'offline'

type SessionState = {
  status: ConnStatus
  observation: Observation | null
  lastError: string | null
  connect: () => Promise<void>
  step: (action: Action) => Promise<void>
  close: () => void
}

let client: RelayClient | null = null

export const useSession = create<SessionState>((set, get) => ({
  status: 'idle',
  observation: null,
  lastError: null,

  connect: async () => {
    if (get().status === 'online' || get().status === 'connecting') return
    set({ status: 'connecting', lastError: null })
    client = new RelayClient()
    try {
      await client.connect({
        onObservation: (observation) => set({ observation }),
        onStatus: (status) => set({ status }),
        onError: (message) => set({ lastError: message })
      })
    } catch (err) {
      set({ status: 'offline', lastError: String(err) })
    }
  },

  step: async (action) => {
    await client?.step(action)
  },

  close: () => {
    client?.close()
    client = null
    set({ status: 'idle' })
  }
}))
