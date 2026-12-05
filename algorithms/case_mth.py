"""
CASE-MTH: Carbon-Aware Slack-Enriched Multi-Tier Hybrid Scheduling Algorithm.
Joint DVFS-Migration co-design featuring:
- Dynamic DVFS frequency scaling calibrated against SLA slack bounds
- Cross-tier workload shifting based on regional carbon intensity profiles CI_k(t)
- Spatial locality & data sovereignty compliance enforcement (R_i)
- Comprehensive multi-tier network transmission dissipation model (β_tx, β_rx)
- Optimized candidate node sampling for high-speed simulation execution.
"""

import numpy as np
from typing import Dict, Tuple
from .base_scheduler import BaseScheduler
from config import ContinuumConfig
from workload_generator import TaskWorkload
from carbon_tracker import CarbonTracker

class CASEMTHScheduler(BaseScheduler):
    def __init__(self, continuum_config: ContinuumConfig, carbon_tracker: CarbonTracker):
        super().__init__("CASE-MTH", continuum_config, carbon_tracker)
        # Pre-group candidate node indices by sub-region for rapid lookup
        self.sub_region_nodes: Dict[str, list] = {}
        for nid, node in self.config.nodes.items():
            self.sub_region_nodes.setdefault(node.sub_region, []).append(nid)

    def schedule_task(
        self,
        task: TaskWorkload,
        current_time: float,
        node_availabilities: Dict[int, float]
    ) -> Tuple[int, float]:
        best_node_id = None
        best_freq = 1.0
        min_cost_utility = float('inf')

        origin_node = self.config.nodes[task.origin_node_id]

        # Select candidate nodes: eligible origin node + fastest-available eligible node per carbon sub-region
        candidate_node_ids = self.get_candidate_nodes(
            task, current_time, node_availabilities, self.sub_region_nodes, prefer_fastest=True
        )

        # Protect latency-critical tasks at full clock frequency; throttle DVFS for delay-tolerant tasks
        freq_steps = [1.0] if task.criticality_flag == 1 else [1.0, 0.8, 0.6, 0.5]

        for node_id in candidate_node_ids:
            node = self.config.nodes[node_id]
            net_transfer_duration, e_net_kwh, c_net_kg = self.estimate_network_transfer(
                task, origin_node, node, current_time
            )

            avail_time = node_availabilities.get(node_id, current_time)
            start_time = max(current_time, avail_time) + net_transfer_duration

            for freq in freq_steps:
                effective_gflops = node.compute_gflops * freq
                exec_duration = task.gflops_required / effective_gflops
                finish_time = start_time + exec_duration

                power_watts = self.config.get_power_watts(node_id, freq, task.cpu_demand_ratio)
                e_exec_kwh, c_exec_kg = self.carbon_tracker.calculate_operational_emissions(
                    node.sub_region, start_time, exec_duration, power_watts
                )

                total_carbon_kg = c_exec_kg + c_net_kg
                total_energy_kwh = e_exec_kwh + e_net_kwh

                slack_penalty = 0.0
                if finish_time > task.deadline:
                    overdue = finish_time - task.deadline
                    slack_penalty = 1e5 * (1.0 + overdue) if task.criticality_flag == 1 else 1e2 * (1.0 + overdue)

                # WAN locality guard: keep latency-critical tasks on local/Private tiers when feasible
                wan_guard = (
                    0.012
                    if (task.criticality_flag == 1 and node.tier == 'Public' and node_id != task.origin_node_id)
                    else 0.0
                )

                # Joint Carbon-Energy-Slack Objective Utility Function
                utility = (100.0 * total_carbon_kg) + (65.0 * total_energy_kwh) + wan_guard + slack_penalty

                if utility < min_cost_utility:
                    min_cost_utility = utility
                    best_node_id = node_id
                    best_freq = freq

        if best_node_id is None:
            private_nodes = self.sub_region_nodes.get('Private_DC', [task.origin_node_id])
            best_node_id = min(private_nodes, key=lambda nid: node_availabilities.get(nid, current_time))

        return best_node_id, best_freq
