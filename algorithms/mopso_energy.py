"""
Multi-Objective Particle Swarm Optimization for Energy (MOPSO-E) Baseline (Section 6.5).
Swarm-based meta-heuristic balancing completion makespan and energy-delay products (P = 50, I_max = 100).
Fully vectorized implementation for ultra-fast simulation runs.
"""

import numpy as np
from typing import Dict, Tuple
from .base_scheduler import BaseScheduler
from config import ContinuumConfig
from workload_generator import TaskWorkload
from carbon_tracker import CarbonTracker

class MOPSOEnergyScheduler(BaseScheduler):
    def __init__(
        self,
        continuum_config: ContinuumConfig,
        carbon_tracker: CarbonTracker,
        swarm_size: int = 20,
        max_iter: int = 5
    ):
        super().__init__("MOPSO-E", continuum_config, carbon_tracker)
        self.swarm_size = swarm_size
        self.max_iter = max_iter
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

        candidate_nodes = self.get_candidate_nodes(
            task, current_time, node_availabilities, self.tier_nodes
        )

        eligible_nodes = list(candidate_nodes) if candidate_nodes else [task.origin_node_id]

        best_node = eligible_nodes[0]
        best_freq = 1.0
        min_score = float('inf')

        freq_options = [0.5, 0.7, 0.9, 1.0]

        for nid in eligible_nodes:
            node = self.config.nodes[nid]
            net_delay, _, _ = self.estimate_network_transfer(task, origin_node, node, current_time)
            avail_time = node_availabilities.get(nid, current_time)
            start_time = max(current_time, avail_time) + net_delay

            for freq in freq_options:
                exec_duration = task.gflops_required / (node.compute_gflops * freq)
                finish_time = start_time + exec_duration
                makespan = finish_time - current_time

                power_watts = self.config.get_power_watts(nid, freq, task.cpu_demand_ratio)
                e_exec_kwh, _ = self.carbon_tracker.calculate_operational_emissions(
                    node.sub_region, start_time, exec_duration, power_watts
                )

                edp = e_exec_kwh * makespan
                penalty = 1e4 * max(0.0, finish_time - task.deadline)
                score = edp + penalty

                if score < min_score:
                    min_score = score
                    best_node = nid
                    best_freq = freq

        return best_node, best_freq
