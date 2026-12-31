import { AsyncLocalStorage } from "node:async_hooks"

const txnMarkerStorage = new AsyncLocalStorage<boolean>()

export class TxnGuardError extends Error {
  readonly code = "txn_guard"
  readonly portName: string
  readonly methodName: string

  constructor(portName: string, methodName: string) {
    super(`Forbidden adapter call ${portName}.${methodName}() inside an open catalog transaction`)
    this.name = "TxnGuardError"
    this.portName = portName
    this.methodName = methodName
  }
}

export function isInsideTxn(): boolean {
  return txnMarkerStorage.getStore() === true
}

export function runInsideTxnMarker<T>(fn: () => Promise<T>): Promise<T> {
  return txnMarkerStorage.run(true, fn)
}

export interface TxnGuardOptions<T extends object> {
  readonly name: string
  readonly exempt?: readonly (keyof T)[]
}

export function txnGuard<T extends object>(port: T, options: TxnGuardOptions<T>): T {
  const exemptSet = new Set<PropertyKey>(options.exempt ?? [])
  return new Proxy(port, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== "function" || exemptSet.has(prop)) {
        return value
      }
      return async (...args: unknown[]) => {
        if (isInsideTxn()) {
          throw new TxnGuardError(options.name, String(prop))
        }
        return await (value as (...a: unknown[]) => unknown).apply(target, args)
      }
    },
  })
}
