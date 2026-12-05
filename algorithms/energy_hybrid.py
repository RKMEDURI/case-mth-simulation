"""
Energy-Conscious Hybrid Scheduling (ECHS) Baseline (Section 6.5).
Macro-level heuristic prioritizing server consolidation and bin-packing to maximize node sleep states, lacking WAN energy accounting.
"""

from typing import Dict, Tuple
from .base_scheduler import BaseScheduler
from config import ContinuumConfig
from workload_generator import TaskWorkload
from carbon_tracker import CarbonTracker

class EnergyHybridScheduler(BaseScheduler):
    def __init__(self, continuum_config: ContinuumConfig, carbon_tracker: CarbonTracker):
        super().__init__("Energy-Conscious Hybrid (ECHS)", continuum_config, carbon_tracker)

    def schedule_task(
        self,
        task: TaskWorkload,
        current_time: float,
        node_availabilities: Dict[int, float]
    ) -> Tuple[int, float]:
        # Bin-packing heuristic: consolidate onto active Private/Public nodes within a bounded queue window
        best_node_id = None
        min_idle_delta = float('inf')

        for node_id, node in self.config.nodes.items():
            if not self.is_node_eligible(task, node):
                continue

            avail_time = node_availabilities.get(node_id, current_time)
            if avail_time > current_time:
                gap = avail_time - current_time
                if gap < 2.0 and gap < min_idle_delta:
                    min_idle_delta = gap
                    best_node_id = node_id

        # If no active candidate within consolidation window, fall back to earliest Private DC node
        if best_node_id is None:
            private_nodes = [
                nid for nid, n in self.config.nodes.items()
                if n.tier == 'Private' and self.is_node_eligible(task, n)
            ]
            if private_nodes:
                best_node_id = min(private_nodes, key=lambda nid: node_availabilities.get(nid, current_time))
            else:
                best_node_id = task.origin_node_id

        return best_node_id, 1.0
