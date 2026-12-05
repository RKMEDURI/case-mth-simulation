"""
Base abstract class for all workload placement & scheduling algorithms.
"""

from abc import ABC, abstractmethod
from typing import Dict, Tuple, Any
from config import ContinuumConfig, NodeConfig
from workload_generator import TaskWorkload
from carbon_tracker import CarbonTracker

class BaseScheduler(ABC):
    def __init__(self, name: str, continuum_config: ContinuumConfig, carbon_tracker: CarbonTracker):
        self.name = name
        self.config = continuum_config
        self.carbon_tracker = carbon_tracker

    def check_sovereignty_compliance(self, task: TaskWorkload, target_node: NodeConfig) -> bool:
        """Enforces spatial locality & data sovereignty compliance rules R_i."""
        rule = task.sovereignty_rule
        tier = target_node.tier
        
        if rule == 'Any_Tier':
            return True
        elif rule == 'Restricted_Edge_Private':
            return tier in ['Edge', 'Private']
        elif rule == 'Private_Only':
            return tier == 'Private'
        elif rule == 'Edge_Only':
            return tier == 'Edge'
        return True

    def is_node_eligible(self, task: TaskWorkload, target_node: NodeConfig) -> bool:
        """Checks both data sovereignty compliance and host RAM capacity."""
        return (
            target_node.ram_gb >= task.ram_demand_gb
            and self.check_sovereignty_compliance(task, target_node)
        )

    def get_candidate_nodes(
        self,
        task: TaskWorkload,
        current_time: float,
        node_availabilities: Dict[int, float],
        group_nodes: Dict[str, list],
        prefer_fastest: bool = False,
    ) -> set:
        """Selects eligible origin node plus representative eligible node per group (sub-region or tier)."""
        origin_node = self.config.nodes[task.origin_node_id]
        candidate_nodes = set()
        if self.is_node_eligible(task, origin_node):
            candidate_nodes.add(task.origin_node_id)

        for nids in group_nodes.values():
            eligible = [nid for nid in nids if self.is_node_eligible(task, self.config.nodes[nid])]
            if eligible:
                if prefer_fastest:
                    best_in_group = min(
                        eligible,
                        key=lambda nid: (
                            max(node_availabilities.get(nid, current_time), current_time),
                            -self.config.nodes[nid].compute_gflops,
                        ),
                    )
                else:
                    best_in_group = min(
                        eligible,
                        key=lambda nid: node_availabilities.get(nid, current_time),
                    )
                candidate_nodes.add(best_in_group)
        return candidate_nodes

    def estimate_network_transfer(
        self, task: TaskWorkload, origin_node: NodeConfig, target_node: NodeConfig, current_time: float
    ) -> Tuple[float, float, float]:
        """
        Estimates (transfer_duration_sec, network_energy_kwh, network_carbon_kg).
        Local execution on the origin node incurs zero network transfer overhead.
        """
        if target_node.node_id == task.origin_node_id:
            return 0.0, 0.0, 0.0

        link_key = (origin_node.tier, target_node.tier)
        net_link = self.config.network_links.get(link_key, self.config.network_links[('Public', 'Public')])

        data_transfer_mb = task.payload_in_mb + task.payload_out_mb
        net_duration = (data_transfer_mb * 8.0) / net_link.bandwidth_mbps + (net_link.latency_ms / 1000.0)

        e_net_joules = (task.payload_in_mb * net_link.beta_tx_j_mb) + (task.payload_out_mb * net_link.beta_rx_j_mb)
        e_net_kwh = e_net_joules / 3.6e6
        ci_net = self.carbon_tracker.get_carbon_intensity(target_node.sub_region, current_time)
        c_net_kg = (e_net_kwh * ci_net) / 1000.0
        return net_duration, e_net_kwh, c_net_kg

    @abstractmethod
    def schedule_task(
        self,
        task: TaskWorkload,
        current_time: float,
        node_availabilities: Dict[int, float]  # Map of node_id -> next available time (sec)
    ) -> Tuple[int, float]:
        """
        Determines target node ID and DVFS clock frequency scaling factor f ∈ [0.5, 1.0].
        
        Returns:
            (target_node_id, dvfs_frequency_factor)
        """
        pass
