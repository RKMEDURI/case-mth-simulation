"""
Latency-Aware Scheduling (LAS) Baseline (Section 6.5).
Prioritizes minimum communication hop and execution delay, routing tasks strictly to the highest-frequency available core.
"""

from typing import Dict, Tuple
from .base_scheduler import BaseScheduler
from config import ContinuumConfig
from workload_generator import TaskWorkload
from carbon_tracker import CarbonTracker

class LatencyAwareScheduler(BaseScheduler):
    def __init__(self, continuum_config: ContinuumConfig, carbon_tracker: CarbonTracker):
        super().__init__("Latency-Aware (LAS)", continuum_config, carbon_tracker)
        self.tier_nodes: Dict[str, list] = {}
        for nid, node in self.config.nodes.items():
            self.tier_nodes.setdefault(node.tier, []).append(nid)

    def schedule_task(
        self,
        task: TaskWorkload,
        current_time: float,
        node_availabilities: Dict[int, float]
    ) -> Tuple[int, float]:
        origin_node = self.config.nodes[task.origin_node_id]
        best_node_id = None
        min_total_delay = float('inf')

        candidate_nodes = self.get_candidate_nodes(
            task, current_time, node_availabilities, self.tier_nodes
        )

        for node_id in candidate_nodes:
            node = self.config.nodes[node_id]
            net_delay, _, _ = self.estimate_network_transfer(task, origin_node, node, current_time)

            exec_duration = task.gflops_required / node.compute_gflops
            avail_time = node_availabilities.get(node_id, current_time)
            queue_delay = max(0.0, avail_time - current_time)

            total_delay = net_delay + queue_delay + exec_duration
            if total_delay < min_total_delay:
                min_total_delay = total_delay
                best_node_id = node_id

        if best_node_id is None:
            best_node_id = task.origin_node_id

        return best_node_id, 1.0
