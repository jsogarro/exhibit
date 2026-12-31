import { z } from "zod"
import { clusterBootstrap } from "../stats"
import { correctedRate, predictionPoweredMean, wilsonInterval } from "./estimators"

function calculate([method, ...args]: string[]) {
  if (method === "wilson" && args.length === 2) return wilsonInterval(Number(args[0]), Number(args[1]))
  if (method === "rogan-gladen" && args.length === 4) {
    return correctedRate(Number(args[0]), Number(args[1]), { sensitivity: Number(args[2]), specificity: Number(args[3]) })
  }
  if (method === "cluster-bootstrap" && args.length === 1) {
    const clusters = z.array(z.array(z.number()).min(1)).min(1).parse(JSON.parse(args[0]))
    return clusterBootstrap(clusters)
  }
  if (method === "ppi" && args.length === 2) {
    const predictions = z.array(z.number()).parse(JSON.parse(args[0]))
    const pairs = z.array(z.object({ label: z.number(), prediction: z.number() })).parse(JSON.parse(args[1]))
    return predictionPoweredMean(predictions, pairs)
  }
  throw new Error("Expected wilson k n, rogan-gladen k n sensitivity specificity, cluster-bootstrap clusters, or ppi predictions pairs")
}

console.log(JSON.stringify(calculate(process.argv.slice(2)), null, 2))
