/**
 * Workload Generator Module for Client-Side JS Simulator.
 * Synthesizes Borg, Alibaba PAI, DataCo supply chain traces.
 */

class WorkloadGenerator {
    constructor(numNodes = 128, seed = 42) {
        this.numNodes = numNodes;
        this.seed = seed;
    }

    _createRng(seed) {
        let state = (seed >>> 0) || 1;
        return () => {
            state = (state + 0x6D2B79F5) >>> 0;
            let t = Math.imul(state ^ (state >>> 15), 1 | state);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296.0;
        };
    }

    _sampleLogNormal(rng, mean = 3.5, sigma = 1.2, minVal = 0.1, maxVal = 1200.0) {
        const u1 = Math.max(rng(), 1e-12);
        const u2 = rng();
        const z = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
        const val = Math.exp(mean + sigma * z);
        return Math.max(minVal, Math.min(maxVal, val));
    }

    generateWorkloadStream(numTasks = 3000, durationSec = 86400.0) {
        const rng = this._createRng(this.seed);
        const arrivals = [];

        // Non-homogeneous Poisson thinning with daytime peak around 12:00-14:00
        while (arrivals.length < numTasks) {
            const candidate = rng() * durationSec;
            const prob = 0.4 + 0.6 * Math.sin(Math.PI * (candidate / durationSec));
            if (rng() < prob) {
                arrivals.push(candidate);
            }
        }
        arrivals.sort((a, b) => a - b);

        const tasks = [];

        for (let i = 0; i < numTasks; i++) {
            const arrivalTime = arrivals[i];
            const randVal = rng();

            let traceType = 'Google_Borg';
            if (randVal > 0.45 && randVal <= 0.80) traceType = 'Alibaba_PAI';
            else if (randVal > 0.80) traceType = 'DataCo_SupplyChain';

            let cpuDemand, ramDemand, gflopsRequired, originNode, sovereignty;

            if (traceType === 'Google_Borg') {
                cpuDemand = 0.1 + rng() * 0.4;
                ramDemand = 1.0 + rng() * 15.0;
                gflopsRequired = 5.0 + rng() * 45.0;
                originNode = Math.floor(rng() * 64);
                sovereignty = 'Any_Tier';
            } else if (traceType === 'Alibaba_PAI') {
                cpuDemand = 0.6 + rng() * 0.4;
                ramDemand = 8.0 + rng() * 56.0;
                gflopsRequired = 100.0 + rng() * 700.0;
                originNode = Math.floor(rng() * 96);
                sovereignty = rng() > 0.3 ? 'Any_Tier' : 'Restricted_Edge_Private';
            } else {
                cpuDemand = 0.2 + rng() * 0.4;
                ramDemand = 2.0 + rng() * 14.0;
                gflopsRequired = 10.0 + rng() * 70.0;
                originNode = Math.floor(rng() * 64);
                sovereignty = rng() > 0.4 ? 'Restricted_Edge_Private' : 'Private_Only';
            }

            const dIn = this._sampleLogNormal(rng, 3.5, 1.2, 0.1, 1200.0);
            const dOut = this._sampleLogNormal(rng, 3.5, 1.2, 0.1, 1200.0);
            const criticality = rng() < 0.35 ? 1 : 0;
            const slack = criticality === 1 ? (0.05 + rng() * 0.15) : (0.50 + rng() * 3.50);

            const totalPayloadMb = dIn + dOut;
            const netNominal = originNode < 64
                ? (totalPayloadMb * 8.0) / 114.6 + 0.025
                : (totalPayloadMb * 8.0) / 5000.0 + 0.015;

            const tauBase = (gflopsRequired / 50.0) + netNominal;
            const deadline = arrivalTime + tauBase * (1.0 + slack);

            tasks.push({
                taskId: i,
                sourceTrace: traceType,
                arrivalTime: Math.round(arrivalTime * 100) / 100,
                cpuDemandRatio: Math.round(cpuDemand * 100) / 100,
                ramDemandGb: Math.round(ramDemand * 10) / 10,
                gflopsRequired: Math.round(gflopsRequired * 10) / 10,
                payloadInMb: Math.round(dIn * 10) / 10,
                payloadOutMb: Math.round(dOut * 10) / 10,
                criticalityFlag: criticality,
                slackFactor: Math.round(slack * 100) / 100,
                tauBaseSec: Math.round(tauBase * 100) / 100,
                deadline: Math.round(deadline * 100) / 100,
                sovereigntyRule: sovereignty,
                originNodeId: originNode
            });
        }

        return tasks;
    }
}
