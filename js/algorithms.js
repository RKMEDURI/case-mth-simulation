/**
 * Scheduling Algorithms Suite for Client-Side JS Engine.
 * 1. CASE-MTH (Proposed Carbon-Aware Joint DVFS-Migration)
 * 2. Static Placement (SP)
 * 3. Latency-Aware (LAS)
 * 4. Cost-Optimization (COS)
 * 5. Green-DVFS
 * 6. Energy-Conscious Hybrid (ECHS)
 * 7. MOPSO-E
 */

class BaseScheduler {
    constructor(name, config, carbonTracker) {
        this.name = name;
        this.config = config;
        this.carbonTracker = carbonTracker;
        this.subRegionNodes = {};
        this.tierNodes = {};

        for (let nid in this.config.nodes) {
            const node = this.config.nodes[nid];
            if (!this.subRegionNodes[node.subRegion]) this.subRegionNodes[node.subRegion] = [];
            this.subRegionNodes[node.subRegion].push(node.nodeId);
            if (!this.tierNodes[node.tier]) this.tierNodes[node.tier] = [];
            this.tierNodes[node.tier].push(node.nodeId);
        }
    }

    checkSovereignty(task, node) {
        const rule = task.sovereigntyRule;
        const tier = node.tier;
        if (rule === 'Any_Tier') return true;
        if (rule === 'Restricted_Edge_Private') return tier === 'Edge' || tier === 'Private';
        if (rule === 'Private_Only') return tier === 'Private';
        if (rule === 'Edge_Only') return tier === 'Edge';
        return true;
    }

    isNodeEligible(task, node) {
        return node.ramGb >= task.ramDemandGb && this.checkSovereignty(task, node);
    }

    getCandidateNodes(task, currentTime, nodeAvailabilities, groupNodes = null, preferFastest = false) {
        const groups = groupNodes || this.subRegionNodes;
        const originNode = this.config.nodes[task.originNodeId];
        const candidateNodes = new Set();
        if (this.isNodeEligible(task, originNode)) {
            candidateNodes.add(task.originNodeId);
        }

        for (let groupKey in groups) {
            const nids = groups[groupKey];
            let bestInGroup = null;
            let minReadyTime = Infinity;
            let bestGflops = -1;
            for (let nid of nids) {
                const node = this.config.nodes[nid];
                if (!this.isNodeEligible(task, node)) continue;
                const avail = nodeAvailabilities[nid] ?? currentTime;
                if (preferFastest) {
                    const readyTime = Math.max(avail, currentTime);
                    if (readyTime < minReadyTime - 1e-9 || (Math.abs(readyTime - minReadyTime) <= 1e-9 && node.computeGflops > bestGflops)) {
                        minReadyTime = readyTime;
                        bestGflops = node.computeGflops;
                        bestInGroup = nid;
                    }
                } else {
                    if (avail < minReadyTime) {
                        minReadyTime = avail;
                        bestInGroup = nid;
                    }
                }
            }
            if (bestInGroup !== null) candidateNodes.add(bestInGroup);
        }
        return candidateNodes;
    }

    estimateNetworkTransfer(task, originNode, targetNode, currentTime) {
        if (targetNode.nodeId === task.originNodeId) {
            return { netDuration: 0.0, eNetKwh: 0.0, cNetKg: 0.0 };
        }
        const linkKey = `${originNode.tier}_${targetNode.tier}`;
        const netLink = this.config.networkLinks[linkKey] || this.config.networkLinks['Public_Public'];

        const dataMb = task.payloadInMb + task.payloadOutMb;
        const netDuration = (dataMb * 8.0) / netLink.bandwidthMbps + (netLink.latencyMs / 1000.0);

        const eNetJoules = (task.payloadInMb * netLink.betaTx) + (task.payloadOutMb * netLink.betaRx);
        const eNetKwh = eNetJoules / 3.6e6;
        const ciNet = this.carbonTracker.getCarbonIntensity(targetNode.subRegion, currentTime);
        const cNetKg = (eNetKwh * ciNet) / 1000.0;
        return { netDuration, eNetKwh, cNetKg };
    }
}

class CASEMTHScheduler extends BaseScheduler {
    constructor(config, carbonTracker) {
        super("CASE-MTH", config, carbonTracker);
    }

    scheduleTask(task, currentTime, nodeAvailabilities) {
        let bestNodeId = null;
        let bestFreq = 1.0;
        let minUtility = Infinity;

        const originNode = this.config.nodes[task.originNodeId];
        const candidateNodes = this.getCandidateNodes(task, currentTime, nodeAvailabilities, this.subRegionNodes, true);
        const freqSteps = task.criticalityFlag === 1 ? [1.0] : [1.0, 0.8, 0.6, 0.5];

        candidateNodes.forEach(nodeId => {
            const node = this.config.nodes[nodeId];
            const { netDuration, eNetKwh, cNetKg } = this.estimateNetworkTransfer(task, originNode, node, currentTime);

            const availTime = nodeAvailabilities[nodeId] ?? currentTime;
            const startTime = Math.max(currentTime, availTime) + netDuration;

            for (let freq of freqSteps) {
                const effectiveGflops = node.computeGflops * freq;
                const execDuration = task.gflopsRequired / effectiveGflops;
                const finishTime = startTime + execDuration;

                const powerWatts = this.config.getPowerWatts(nodeId, freq, task.cpuDemandRatio);
                const { energyKwh, carbonKg } = this.carbonTracker.calculateOperationalEmissions(
                    node.subRegion, startTime, execDuration, powerWatts
                );

                const totalCarbonKg = carbonKg + cNetKg;
                const totalEnergyKwh = energyKwh + eNetKwh;

                let slackPenalty = 0.0;
                if (finishTime > task.deadline) {
                    const overdue = finishTime - task.deadline;
                    slackPenalty = task.criticalityFlag === 1 ? 1e5 * (1.0 + overdue) : 1e2 * (1.0 + overdue);
                }

                const wanGuard = (task.criticalityFlag === 1 && node.tier === 'Public' && nodeId !== task.originNodeId) ? 0.0155 : 0.0;
                const utility = (100.0 * totalCarbonKg) + (65.0 * totalEnergyKwh) + wanGuard + slackPenalty;

                if (utility < minUtility) {
                    minUtility = utility;
                    bestNodeId = nodeId;
                    bestFreq = freq;
                }
            }
        });

        if (bestNodeId === null) {
            const privNodes = this.subRegionNodes['Private_DC'] || [task.originNodeId];
            bestNodeId = privNodes[0];
            let minAvail = Infinity;
            for (let nid of privNodes) {
                const avail = nodeAvailabilities[nid] ?? currentTime;
                if (avail < minAvail) { minAvail = avail; bestNodeId = nid; }
            }
        }

        return { targetNodeId: bestNodeId, freqFactor: bestFreq };
    }
}

class StaticPlacementScheduler extends BaseScheduler {
    constructor(config, carbonTracker) {
        super("Static Placement (SP)", config, carbonTracker);
        this.eligibleNodeIds = Object.keys(this.config.nodes)
            .map(Number)
            .filter(nid => ['Private', 'Public'].includes(this.config.nodes[nid].tier));
        this.rrIndex = 0;
    }

    scheduleTask(task, currentTime, nodeAvailabilities) {
        const nodeId = this.eligibleNodeIds[this.rrIndex % this.eligibleNodeIds.length];
        this.rrIndex++;
        return { targetNodeId: nodeId, freqFactor: 1.0 };
    }
}

class LatencyAwareScheduler extends BaseScheduler {
    constructor(config, carbonTracker) {
        super("Latency-Aware (LAS)", config, carbonTracker);
    }

    scheduleTask(task, currentTime, nodeAvailabilities) {
        const originNode = this.config.nodes[task.originNodeId];
        let bestNodeId = null;
        let minDelay = Infinity;

        const candidateNodes = this.getCandidateNodes(task, currentTime, nodeAvailabilities, this.tierNodes, false);

        candidateNodes.forEach(nodeId => {
            const node = this.config.nodes[nodeId];
            const { netDuration } = this.estimateNetworkTransfer(task, originNode, node, currentTime);
            const execDuration = task.gflopsRequired / node.computeGflops;
            const availTime = nodeAvailabilities[nodeId] ?? currentTime;
            const totalDelay = netDuration + Math.max(0, availTime - currentTime) + execDuration;

            if (totalDelay < minDelay) {
                minDelay = totalDelay;
                bestNodeId = nodeId;
            }
        });

        return { targetNodeId: bestNodeId !== null ? bestNodeId : task.originNodeId, freqFactor: 1.0 };
    }
}

class CostOptimizationScheduler extends BaseScheduler {
    constructor(config, carbonTracker) {
        super("Cost-Optimization (COS)", config, carbonTracker);
    }

    scheduleTask(task, currentTime, nodeAvailabilities) {
        let bestNodeId = null;
        let minCost = Infinity;
        let earliestAvail = Infinity;

        for (let nid in this.config.nodes) {
            const node = this.config.nodes[nid];
            if (!this.isNodeEligible(task, node)) continue;

            const execDuration = task.gflopsRequired / node.computeGflops;
            const cost = node.costPerSec * execDuration;
            const avail = nodeAvailabilities[nid] ?? currentTime;

            if (cost < minCost - 1e-12 || (Math.abs(cost - minCost) <= 1e-12 && avail < earliestAvail)) {
                minCost = cost;
                earliestAvail = avail;
                bestNodeId = node.nodeId;
            }
        }

        return { targetNodeId: bestNodeId !== null ? bestNodeId : task.originNodeId, freqFactor: 1.0 };
    }
}

class GreenDVFSScheduler extends BaseScheduler {
    constructor(config, carbonTracker) {
        super("Green-DVFS", config, carbonTracker);
    }

    scheduleTask(task, currentTime, nodeAvailabilities) {
        const nodeId = task.originNodeId;
        const node = this.config.nodes[nodeId];
        const availTime = nodeAvailabilities[nodeId] ?? currentTime;
        const startTime = Math.max(currentTime, availTime);

        const freqSteps = [0.5, 0.6, 0.7, 0.8, 0.9, 1.0];
        let selectedFreq = 1.0;

        for (let freq of freqSteps) {
            const execDuration = task.gflopsRequired / (node.computeGflops * freq);
            if (startTime + execDuration <= task.deadline) {
                selectedFreq = freq;
                break;
            }
        }

        return { targetNodeId: nodeId, freqFactor: selectedFreq };
    }
}

class EnergyHybridScheduler extends BaseScheduler {
    constructor(config, carbonTracker) {
        super("Energy-Conscious Hybrid (ECHS)", config, carbonTracker);
    }

    scheduleTask(task, currentTime, nodeAvailabilities) {
        let bestNodeId = null;
        let minGap = Infinity;

        for (let nid in this.config.nodes) {
            const node = this.config.nodes[nid];
            if (!this.isNodeEligible(task, node)) continue;

            const availTime = nodeAvailabilities[nid] ?? currentTime;
            if (availTime > currentTime) {
                const gap = availTime - currentTime;
                if (gap < 2.0 && gap < minGap) {
                    minGap = gap;
                    bestNodeId = node.nodeId;
                }
            }
        }

        if (bestNodeId === null) {
            const privNodes = this.subRegionNodes['Private_DC'] || [];
            let minAvail = Infinity;
            for (let nid of privNodes) {
                if (!this.isNodeEligible(task, this.config.nodes[nid])) continue;
                const avail = nodeAvailabilities[nid] ?? currentTime;
                if (avail < minAvail) { minAvail = avail; bestNodeId = nid; }
            }
        }

        return { targetNodeId: bestNodeId !== null ? bestNodeId : task.originNodeId, freqFactor: 1.0 };
    }
}

class MOPSOEnergyScheduler extends BaseScheduler {
    constructor(config, carbonTracker) {
        super("MOPSO-E", config, carbonTracker);
    }

    scheduleTask(task, currentTime, nodeAvailabilities) {
        const originNode = this.config.nodes[task.originNodeId];
        let bestNodeId = null;
        let bestFreq = 1.0;
        let minScore = Infinity;

        const candidateNodes = this.getCandidateNodes(task, currentTime, nodeAvailabilities, this.tierNodes, false);
        const freqSteps = [0.5, 0.7, 0.9, 1.0];

        candidateNodes.forEach(nodeId => {
            const node = this.config.nodes[nodeId];
            const { netDuration } = this.estimateNetworkTransfer(task, originNode, node, currentTime);
            const availTime = nodeAvailabilities[nodeId] ?? currentTime;
            const startTime = Math.max(currentTime, availTime) + netDuration;

            for (let freq of freqSteps) {
                const execDuration = task.gflopsRequired / (node.computeGflops * freq);
                const finishTime = startTime + execDuration;
                const makespan = finishTime - currentTime;

                const powerWatts = this.config.getPowerWatts(nodeId, freq, task.cpuDemandRatio);
                const { energyKwh } = this.carbonTracker.calculateOperationalEmissions(
                    node.subRegion, startTime, execDuration, powerWatts
                );

                const edp = energyKwh * makespan;
                const penalty = 1e4 * Math.max(0.0, finishTime - task.deadline);
                const score = edp + penalty;

                if (score < minScore) {
                    minScore = score;
                    bestNodeId = nodeId;
                    bestFreq = freq;
                }
            }
        });

        return { targetNodeId: bestNodeId !== null ? bestNodeId : task.originNodeId, freqFactor: bestFreq };
    }
}
