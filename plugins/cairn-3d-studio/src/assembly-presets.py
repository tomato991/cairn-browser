# SPDX-License-Identifier: MIT
# Pure-data parametric hard-surface assembly presets for @cairn/3d-studio.
# Zero bpy, filesystem, or dynamic-execution imports.

PRESET_NAMES = ("mecha_raijin", "spider_kumo", "scifi_drone")

ALLOWED_PRIMITIVES = frozenset({"box", "cylinder", "cone", "sphere", "torus", "wedge"})
ALLOWED_MATERIALS = frozenset({
    "armor_white_panel",
    "armor_navy_stealth",
    "gunmetal_brushed",
    "gold_anodized",
    "crimson_accent",
    "emissive_cyan",
    "emissive_magenta",
    "emissive_amber",
})
ALLOWED_RIG_GROUPS = frozenset({
    "pelvis",
    "torso",
    "head",
    "arm_l",
    "arm_r",
    "leg_l",
    "leg_r",
    "wings",
    "weapon_l",
    "weapon_r",
})

RIG_GROUP_PIVOTS = {
    "mecha_raijin": {
        "pelvis": [0.0, 0.0, 0.96],
        "torso": [0.0, 0.0, 1.16],
        "head": [0.0, 0.0, 1.78],
        "arm_l": [0.46, 0.0, 1.62],
        "arm_r": [-0.46, 0.0, 1.62],
        "weapon_l": [0.58, -0.18, 1.06],
        "weapon_r": [-0.58, -0.22, 1.08],
        "wings": [0.0, 0.24, 1.56],
        "leg_l": [0.22, 0.0, 0.92],
        "leg_r": [-0.22, 0.0, 0.92],
    },
    "spider_kumo": {
        "pelvis": [0.0, 0.0, 0.62],
        "torso": [0.0, 0.0, 0.78],
        "head": [0.0, -0.52, 0.84],
        "arm_l": [0.58, -0.10, 0.86],
        "arm_r": [-0.58, -0.10, 0.86],
        "weapon_l": [0.68, -0.28, 0.86],
        "weapon_r": [-0.68, -0.28, 0.86],
        "wings": [0.0, 0.34, 0.92],
        "leg_l": [0.46, 0.0, 0.62],
        "leg_r": [-0.46, 0.0, 0.62],
    },
    "scifi_drone": {
        "pelvis": [0.0, 0.0, 0.24],
        "torso": [0.0, 0.0, 0.56],
        "head": [0.0, -0.78, 0.44],
        "arm_l": [0.44, -0.08, 0.48],
        "arm_r": [-0.44, -0.08, 0.48],
        "weapon_l": [0.52, -0.14, 0.40],
        "weapon_r": [-0.52, -0.14, 0.40],
        "wings": [0.0, 0.04, 0.64],
        "leg_l": [0.34, 0.0, 0.24],
        "leg_r": [-0.34, 0.0, 0.24],
    },
}


def _part(
    name,
    primitive,
    pos,
    scale,
    material="gunmetal_brushed",
    rig_group="torso",
    rot=None,
    bevel_w=0.012,
    bevel_seg=2,
    mirror_x=False,
):
    return {
        "name": name,
        "primitive": primitive,
        "pos": [round(float(pos[0]), 5), round(float(pos[1]), 5), round(float(pos[2]), 5)],
        "rot": [0.0, 0.0, 0.0]
        if rot is None
        else [round(float(rot[0]), 5), round(float(rot[1]), 5), round(float(rot[2]), 5)],
        "scale": [round(float(scale[0]), 5), round(float(scale[1]), 5), round(float(scale[2]), 5)],
        "bevel": {"width": round(float(bevel_w), 5), "segments": int(bevel_seg)},
        "mirrorX": bool(mirror_x),
        "rigGroup": rig_group,
        "material": material,
    }


def _mirror_rig_group(rig_group):
    if rig_group.endswith("_l"):
        return rig_group[:-2] + "_r"
    if rig_group.endswith("_r"):
        return rig_group[:-2] + "_l"
    return rig_group


def expand_mirror_parts(parts):
    """Expand mirrorX entries deterministically with _R suffix and _l/_r rig swap."""
    expanded = []
    seen_names = set()
    for part in parts:
        base_name = part["name"]
        if base_name in seen_names:
            raise ValueError(f"Duplicate part name: {base_name}")
        seen_names.add(base_name)
        primary = {
            "name": base_name,
            "primitive": part["primitive"],
            "pos": list(part["pos"]),
            "rot": list(part.get("rot", [0.0, 0.0, 0.0])),
            "scale": list(part["scale"]),
            "bevel": dict(part.get("bevel", {"width": 0.01, "segments": 2})),
            "rigGroup": part.get("rigGroup", "torso"),
            "material": part.get("material", "gunmetal_brushed"),
        }
        expanded.append(primary)
        if part.get("mirrorX"):
            mirror_name = f"{base_name}_R"
            if mirror_name in seen_names:
                raise ValueError(f"Mirrored part name collision: {mirror_name}")
            seen_names.add(mirror_name)
            pos = primary["pos"]
            rot = primary["rot"]
            expanded.append({
                "name": mirror_name,
                "primitive": primary["primitive"],
                "pos": [round(-pos[0], 5), pos[1], pos[2]],
                "rot": [rot[0], round(-rot[1], 5), round(-rot[2], 5)],
                "scale": list(primary["scale"]),
                "bevel": dict(primary["bevel"]),
                "rigGroup": _mirror_rig_group(primary["rigGroup"]),
                "material": primary["material"],
            })
    return expanded


def _build_mecha_raijin():
    p = []
    # Pelvis & waist assembly
    p.append(_part("pelvis_core", "box", [0.0, 0.0, 0.96], [0.34, 0.24, 0.16], "gunmetal_brushed", "pelvis", bevel_w=0.018))
    p.append(_part("pelvis_front_skirt", "wedge", [0.0, -0.14, 0.95], [0.18, 0.12, 0.20], "armor_white_panel", "pelvis", [0.22, 0.0, 0.0], 0.016))
    p.append(_part("pelvis_front_crest", "box", [0.0, -0.175, 0.98], [0.08, 0.04, 0.12], "gold_anodized", "pelvis", bevel_w=0.006))
    p.append(_part("pelvis_rear_skirt", "wedge", [0.0, 0.14, 0.94], [0.22, 0.12, 0.18], "armor_navy_stealth", "pelvis", [-0.25, 0.0, 3.14159], 0.016))
    p.append(_part("pelvis_hip_axle", "cylinder", [0.0, 0.0, 0.92], [0.09, 0.09, 0.48], "gunmetal_brushed", "pelvis", [0.0, 1.5708, 0.0], 0.008))
    p.append(_part("pelvis_skirt_front", "wedge", [0.16, -0.14, 0.94], [0.13, 0.08, 0.18], "armor_white_panel", "pelvis", [0.28, 0.0, -0.18], 0.01, mirror_x=True))
    p.append(_part("pelvis_skirt_side", "box", [0.26, 0.0, 0.95], [0.05, 0.22, 0.20], "armor_navy_stealth", "pelvis", [0.0, -0.16, 0.0], 0.01, mirror_x=True))
    p.append(_part("pelvis_skirt_trim", "box", [0.28, 0.0, 0.87], [0.03, 0.18, 0.03], "crimson_accent", "pelvis", [0.0, -0.16, 0.0], 0.005, mirror_x=True))
    p.append(_part("pelvis_rear_vernier", "cone", [0.11, 0.18, 0.92], [0.07, 0.07, 0.10], "gunmetal_brushed", "pelvis", [1.35, 0.0, 0.0], 0.005, mirror_x=True))

    # Articulated legs (mirrorX -> leg_l + leg_r)
    p.append(_part("leg_hip_ball", "sphere", [0.21, 0.0, 0.91], [0.12, 0.12, 0.12], "gunmetal_brushed", "leg_l", bevel_w=0.0, mirror_x=True))
    p.append(_part("leg_thigh_frame", "cylinder", [0.22, 0.0, 0.72], [0.13, 0.14, 0.36], "gunmetal_brushed", "leg_l", bevel_w=0.008, mirror_x=True))
    p.append(_part("leg_thigh_front", "wedge", [0.22, -0.07, 0.73], [0.18, 0.10, 0.34], "armor_white_panel", "leg_l", [0.06, 0.0, 0.0], 0.018, mirror_x=True))
    p.append(_part("leg_thigh_outer", "box", [0.29, 0.0, 0.74], [0.06, 0.18, 0.30], "armor_navy_stealth", "leg_l", [0.0, -0.05, 0.0], 0.016, mirror_x=True))
    p.append(_part("leg_thigh_vent", "box", [0.32, -0.02, 0.76], [0.02, 0.09, 0.09], "crimson_accent", "leg_l", bevel_w=0.004, mirror_x=True))
    p.append(_part("leg_knee_drum", "cylinder", [0.22, -0.01, 0.53], [0.12, 0.12, 0.18], "gunmetal_brushed", "leg_l", [0.0, 1.5708, 0.0], 0.008, mirror_x=True))
    p.append(_part("leg_knee_guard", "wedge", [0.22, -0.12, 0.56], [0.14, 0.11, 0.18], "armor_white_panel", "leg_l", [-0.18, 0.0, 0.0], 0.016, mirror_x=True))
    p.append(_part("leg_knee_fin", "wedge", [0.22, -0.145, 0.60], [0.05, 0.07, 0.12], "gold_anodized", "leg_l", [0.12, 0.0, 0.0], 0.005, mirror_x=True))
    p.append(_part("leg_shin_frame", "cylinder", [0.22, 0.01, 0.32], [0.12, 0.13, 0.38], "gunmetal_brushed", "leg_l", bevel_w=0.008, mirror_x=True))
    p.append(_part("leg_shin_front", "wedge", [0.22, -0.08, 0.32], [0.17, 0.12, 0.36], "armor_white_panel", "leg_l", [0.08, 0.0, 0.0], 0.018, mirror_x=True))
    p.append(_part("leg_shin_outer", "box", [0.30, 0.02, 0.33], [0.06, 0.20, 0.32], "armor_navy_stealth", "leg_l", [0.0, 0.05, 0.0], 0.016, mirror_x=True))
    p.append(_part("leg_calf_thruster", "cone", [0.22, 0.085, 0.27], [0.085, 0.085, 0.13], "gunmetal_brushed", "leg_l", [0.85, 0.0, 0.0], 0.006, mirror_x=True))
    p.append(_part("leg_calf_glow", "cylinder", [0.22, 0.115, 0.24], [0.045, 0.045, 0.035], "emissive_cyan", "leg_l", [0.85, 0.0, 0.0], 0.002, mirror_x=True))
    p.append(_part("leg_ankle_collar", "cylinder", [0.22, -0.01, 0.13], [0.15, 0.16, 0.08], "armor_navy_stealth", "leg_l", bevel_w=0.008, mirror_x=True))
    p.append(_part("leg_foot_sole", "box", [0.22, -0.05, 0.04], [0.18, 0.32, 0.08], "gunmetal_brushed", "leg_l", bevel_w=0.01, mirror_x=True))
    p.append(_part("leg_foot_toe", "wedge", [0.22, -0.17, 0.07], [0.16, 0.16, 0.10], "crimson_accent", "leg_l", [0.0, 0.0, 0.0], 0.01, mirror_x=True))
    p.append(_part("leg_foot_heel", "box", [0.22, 0.09, 0.07], [0.15, 0.10, 0.09], "armor_navy_stealth", "leg_l", bevel_w=0.008, mirror_x=True))

    # Torso & Arc Reactor
    p.append(_part("torso_abdomen_core", "cylinder", [0.0, 0.0, 1.14], [0.24, 0.20, 0.22], "gunmetal_brushed", "torso", bevel_w=0.01))
    p.append(_part("torso_abdomen_plate", "box", [0.0, -0.09, 1.15], [0.20, 0.08, 0.18], "armor_navy_stealth", "torso", bevel_w=0.01))
    p.append(_part("torso_rib_piston", "cylinder", [0.13, -0.02, 1.15], [0.04, 0.04, 0.18], "gold_anodized", "torso", [0.0, 0.12, 0.0], 0.004, mirror_x=True))
    p.append(_part("torso_chest_block", "box", [0.0, -0.02, 1.44], [0.54, 0.34, 0.38], "armor_navy_stealth", "torso", bevel_w=0.024))
    p.append(_part("torso_chest_upper", "wedge", [0.0, -0.06, 1.58], [0.48, 0.30, 0.18], "armor_white_panel", "torso", [0.15, 0.0, 0.0], 0.020))
    p.append(_part("torso_sternum_crest", "wedge", [0.0, -0.20, 1.42], [0.12, 0.09, 0.24], "gold_anodized", "torso", [-0.15, 0.0, 0.0], 0.008))
    p.append(_part("torso_arc_housing", "cylinder", [0.0, -0.20, 1.46], [0.17, 0.17, 0.05], "gunmetal_brushed", "torso", [1.5708, 0.0, 0.0], 0.006))
    p.append(_part("torso_arc_ring", "torus", [0.0, -0.22, 1.46], [0.15, 0.15, 0.05], "gold_anodized", "torso", [1.5708, 0.0, 0.0], 0.0))
    p.append(_part("torso_arc_core", "cylinder", [0.0, -0.225, 1.46], [0.09, 0.09, 0.03], "emissive_cyan", "torso", [1.5708, 0.0, 0.0], 0.003))
    p.append(_part("torso_chest_plate", "wedge", [0.17, -0.17, 1.45], [0.22, 0.12, 0.26], "armor_white_panel", "torso", [0.1, 0.0, -0.15], 0.018, mirror_x=True))
    p.append(_part("torso_intake_vent", "box", [0.18, -0.21, 1.38], [0.12, 0.06, 0.09], "crimson_accent", "torso", [0.0, 0.0, -0.12], 0.006, mirror_x=True))
    p.append(_part("torso_intake_slat", "box", [0.18, -0.23, 1.38], [0.09, 0.02, 0.02], "gold_anodized", "torso", bevel_w=0.002, mirror_x=True))
    p.append(_part("torso_collar_guard", "wedge", [0.14, -0.02, 1.69], [0.13, 0.26, 0.15], "armor_white_panel", "torso", [0.0, -0.22, 0.0], 0.015, mirror_x=True))
    p.append(_part("torso_neck_shroud", "cylinder", [0.0, -0.01, 1.67], [0.24, 0.24, 0.10], "armor_navy_stealth", "torso", bevel_w=0.015))
    p.append(_part("torso_shoulder_socket", "cylinder", [0.34, 0.0, 1.58], [0.14, 0.14, 0.16], "gunmetal_brushed", "torso", [0.0, 1.5708, 0.0], 0.008, mirror_x=True))
    p.append(_part("torso_back_spine", "box", [0.0, 0.17, 1.42], [0.16, 0.10, 0.38], "gunmetal_brushed", "torso", bevel_w=0.01))
    p.append(_part("torso_pack_mount", "box", [0.0, 0.24, 1.50], [0.30, 0.12, 0.26], "armor_navy_stealth", "torso", bevel_w=0.016))

    # Head with Dual V-Fins
    p.append(_part("head_neck", "cylinder", [0.0, 0.0, 1.71], [0.145, 0.145, 0.14], "gunmetal_brushed", "head", bevel_w=0.008))
    p.append(_part("head_cranium", "box", [0.0, 0.01, 1.88], [0.22, 0.24, 0.20], "armor_white_panel", "head", bevel_w=0.018))
    p.append(_part("head_helmet_top", "wedge", [0.0, 0.02, 1.99], [0.20, 0.24, 0.09], "armor_navy_stealth", "head", bevel_w=0.01))
    p.append(_part("head_crest", "wedge", [0.0, -0.02, 2.04], [0.05, 0.22, 0.12], "crimson_accent", "head", bevel_w=0.005))
    p.append(_part("head_visor", "box", [0.0, -0.11, 1.88], [0.17, 0.04, 0.055], "emissive_cyan", "head", bevel_w=0.004))
    p.append(_part("head_faceplate", "wedge", [0.0, -0.11, 1.81], [0.14, 0.06, 0.09], "armor_white_panel", "head", [0.18, 0.0, 0.0], 0.006))
    p.append(_part("head_chin", "box", [0.0, -0.12, 1.76], [0.07, 0.05, 0.04], "crimson_accent", "head", bevel_w=0.004))
    p.append(_part("head_ear_pod", "cylinder", [0.13, 0.01, 1.88], [0.08, 0.08, 0.06], "gunmetal_brushed", "head", [0.0, 1.5708, 0.0], 0.005, mirror_x=True))
    p.append(_part("head_vfin_center", "box", [0.0, -0.118, 1.94], [0.05, 0.05, 0.06], "gold_anodized", "head", bevel_w=0.004))
    p.append(_part("head_vfin_primary", "wedge", [0.14, -0.115, 2.03], [0.28, 0.03, 0.06], "gold_anodized", "head", [0.22, -0.46, 0.15], 0.004, mirror_x=True))
    p.append(_part("head_vfin_secondary", "wedge", [0.10, -0.11, 2.07], [0.18, 0.025, 0.04], "armor_white_panel", "head", [0.22, -0.72, 0.12], 0.003, mirror_x=True))

    # Articulated Arms (mirrorX -> arm_l + arm_r)
    p.append(_part("arm_shoulder_joint", "sphere", [0.46, 0.0, 1.60], [0.14, 0.14, 0.14], "gunmetal_brushed", "arm_l", bevel_w=0.0, mirror_x=True))
    p.append(_part("arm_pauldron_main", "wedge", [0.54, 0.0, 1.68], [0.26, 0.28, 0.22], "armor_white_panel", "arm_l", [0.0, 0.24, 0.0], 0.022, mirror_x=True))
    p.append(_part("arm_pauldron_fin", "wedge", [0.64, 0.0, 1.76], [0.16, 0.20, 0.12], "armor_navy_stealth", "arm_l", [0.0, 0.48, 0.0], 0.016, mirror_x=True))
    p.append(_part("arm_pauldron_trim", "box", [0.57, -0.115, 1.66], [0.20, 0.055, 0.07], "gold_anodized", "arm_l", [0.0, 0.24, 0.0], 0.005, mirror_x=True))
    p.append(_part("arm_pauldron_vent", "box", [0.68, 0.0, 1.66], [0.04, 0.14, 0.07], "emissive_cyan", "arm_l", [0.0, 0.24, 0.0], 0.003, mirror_x=True))
    p.append(_part("arm_bicep", "cylinder", [0.52, 0.0, 1.42], [0.11, 0.11, 0.24], "gunmetal_brushed", "arm_l", bevel_w=0.006, mirror_x=True))
    p.append(_part("arm_bicep_armor", "box", [0.54, -0.02, 1.42], [0.12, 0.13, 0.18], "armor_white_panel", "arm_l", bevel_w=0.015, mirror_x=True))
    p.append(_part("arm_elbow", "cylinder", [0.52, 0.0, 1.26], [0.10, 0.10, 0.14], "gunmetal_brushed", "arm_l", [0.0, 1.5708, 0.0], 0.006, mirror_x=True))
    p.append(_part("arm_forearm", "box", [0.54, -0.08, 1.12], [0.14, 0.16, 0.26], "armor_navy_stealth", "arm_l", [0.35, 0.0, 0.0], 0.016, mirror_x=True))
    p.append(_part("arm_forearm_shield", "wedge", [0.60, -0.10, 1.12], [0.05, 0.18, 0.24], "armor_white_panel", "arm_l", [0.35, 0.0, 0.0], 0.008, mirror_x=True))
    p.append(_part("arm_wrist_cuff", "cylinder", [0.56, -0.16, 0.98], [0.11, 0.11, 0.06], "gold_anodized", "arm_l", [0.35, 0.0, 0.0], 0.005, mirror_x=True))
    p.append(_part("arm_hand", "box", [0.56, -0.20, 0.91], [0.09, 0.10, 0.09], "gunmetal_brushed", "arm_l", [0.35, 0.0, 0.0], 0.006, mirror_x=True))

    # 4-Wing SERAPH Jump-Pack (wings)
    p.append(_part("seraph_pack_core", "box", [0.0, 0.34, 1.54], [0.34, 0.18, 0.34], "armor_navy_stealth", "wings", bevel_w=0.018))
    p.append(_part("seraph_pack_crest", "wedge", [0.0, 0.42, 1.68], [0.16, 0.14, 0.18], "gold_anodized", "wings", [-0.3, 0.0, 0.0], 0.008))
    p.append(_part("seraph_reactor_vent", "cylinder", [0.0, 0.44, 1.52], [0.12, 0.12, 0.06], "emissive_cyan", "wings", [1.5708, 0.0, 0.0], 0.004))
    p.append(_part("seraph_thruster_bell", "cone", [0.11, 0.42, 1.36], [0.10, 0.10, 0.14], "gunmetal_brushed", "wings", [0.45, 0.0, 0.0], 0.006, mirror_x=True))
    p.append(_part("seraph_thruster_glow", "cylinder", [0.11, 0.45, 1.32], [0.06, 0.06, 0.04], "emissive_amber", "wings", [0.45, 0.0, 0.0], 0.002, mirror_x=True))
    p.append(_part("seraph_pylon_upper", "box", [0.26, 0.37, 1.67], [0.30, 0.10, 0.11], "gunmetal_brushed", "wings", [0.12, -0.42, -0.22], 0.008, mirror_x=True))
    p.append(_part("seraph_pylon_lower", "box", [0.24, 0.37, 1.50], [0.28, 0.09, 0.09], "gunmetal_brushed", "wings", [0.10, 0.28, -0.26], 0.008, mirror_x=True))
    p.append(_part("seraph_wing_up_outer", "wedge", [0.64, 0.44, 1.95], [0.84, 0.07, 0.22], "armor_white_panel", "wings", [0.18, -0.45, -0.22], 0.015, mirror_x=True))
    p.append(_part("seraph_wing_up_inner", "box", [0.54, 0.42, 1.87], [0.70, 0.075, 0.12], "armor_navy_stealth", "wings", [0.18, -0.45, -0.22], 0.008, mirror_x=True))
    p.append(_part("seraph_wing_up_beam", "box", [0.70, 0.44, 1.94], [0.70, 0.03, 0.045], "emissive_cyan", "wings", [0.18, -0.45, -0.22], 0.003, mirror_x=True))
    p.append(_part("seraph_wing_up_tip", "wedge", [0.97, 0.50, 2.12], [0.30, 0.07, 0.14], "gold_anodized", "wings", [0.18, -0.50, -0.22], 0.006, mirror_x=True))
    p.append(_part("seraph_wing_low_outer", "wedge", [0.62, 0.46, 1.44], [0.74, 0.07, 0.18], "armor_white_panel", "wings", [0.12, 0.36, -0.28], 0.015, mirror_x=True))
    p.append(_part("seraph_wing_low_frame", "box", [0.50, 0.44, 1.47], [0.62, 0.075, 0.11], "crimson_accent", "wings", [0.12, 0.36, -0.28], 0.008, mirror_x=True))
    p.append(_part("seraph_wing_low_beam", "box", [0.64, 0.46, 1.42], [0.60, 0.03, 0.04], "emissive_magenta", "wings", [0.12, 0.36, -0.28], 0.003, mirror_x=True))
    p.append(_part("seraph_feather_spar", "box", [0.46, 0.44, 1.62], [0.54, 0.07, 0.08], "gunmetal_brushed", "wings", [0.12, -0.05, -0.26], 0.006, mirror_x=True))
    p.append(_part("seraph_feather_strut_a", "box", [0.64, 0.47, 1.67], [0.28, 0.05, 0.06], "gunmetal_brushed", "wings", [0.14, -0.18, -0.26], 0.004, mirror_x=True))
    p.append(_part("seraph_feather_a", "wedge", [0.78, 0.50, 1.71], [0.42, 0.05, 0.10], "armor_white_panel", "wings", [0.15, -0.12, -0.26], 0.006, mirror_x=True))
    p.append(_part("seraph_feather_strut_b", "box", [0.68, 0.49, 1.58], [0.28, 0.05, 0.06], "gunmetal_brushed", "wings", [0.14, 0.12, -0.26], 0.004, mirror_x=True))
    p.append(_part("seraph_feather_b", "wedge", [0.84, 0.53, 1.56], [0.38, 0.05, 0.09], "armor_navy_stealth", "wings", [0.15, 0.14, -0.26], 0.006, mirror_x=True))

    # Weapon L: Plasma Blade (held in left hand)
    p.append(_part("plasma_pommel", "cone", [0.58, -0.06, 0.88], [0.05, 0.05, 0.08], "gold_anodized", "weapon_l", [-1.5708, 0.0, 0.0], 0.004))
    p.append(_part("plasma_hilt", "cylinder", [0.58, -0.22, 0.90], [0.045, 0.045, 0.28], "gunmetal_brushed", "weapon_l", [1.45, 0.0, 0.0], 0.004))
    p.append(_part("plasma_guard", "box", [0.58, -0.36, 0.92], [0.14, 0.06, 0.10], "armor_navy_stealth", "weapon_l", [1.45, 0.0, 0.0], 0.008))
    p.append(_part("plasma_emitter", "box", [0.58, -0.42, 0.93], [0.08, 0.08, 0.07], "gold_anodized", "weapon_l", [1.45, 0.0, 0.0], 0.005))
    p.append(_part("plasma_blade_core", "box", [0.58, -0.92, 0.99], [0.025, 0.96, 0.055], "emissive_cyan", "weapon_l", [-0.12, 0.0, 0.0], 0.003))
    p.append(_part("plasma_blade_edge", "wedge", [0.58, -0.94, 0.97], [0.018, 0.98, 0.045], "emissive_magenta", "weapon_l", [-0.12, 0.0, 0.0], 0.002))
    p.append(_part("plasma_blade_tip", "wedge", [0.58, -1.456, 1.0546], [0.025, 0.18, 0.055], "emissive_cyan", "weapon_l", [-0.12, 0.0, 0.0], 0.002))

    # Weapon R: Railcannon (held in right hand)
    p.append(_part("rail_stock", "box", [-0.58, -0.02, 0.94], [0.09, 0.30, 0.14], "armor_navy_stealth", "weapon_r", bevel_w=0.008))
    p.append(_part("rail_receiver", "box", [-0.58, -0.28, 0.96], [0.11, 0.42, 0.16], "gunmetal_brushed", "weapon_r", bevel_w=0.01))
    p.append(_part("rail_shroud", "wedge", [-0.58, -0.34, 1.06], [0.10, 0.34, 0.09], "armor_white_panel", "weapon_r", bevel_w=0.008))
    p.append(_part("rail_scope", "cylinder", [-0.58, -0.26, 1.14], [0.055, 0.055, 0.22], "gunmetal_brushed", "weapon_r", [1.5708, 0.0, 0.0], 0.004))
    p.append(_part("rail_scope_lens", "cylinder", [-0.58, -0.37, 1.14], [0.04, 0.04, 0.02], "emissive_amber", "weapon_r", [1.5708, 0.0, 0.0], 0.002))
    p.append(_part("rail_upper", "box", [-0.58, -0.82, 1.01], [0.06, 0.72, 0.045], "armor_white_panel", "weapon_r", bevel_w=0.006))
    p.append(_part("rail_lower", "box", [-0.58, -0.82, 0.91], [0.06, 0.72, 0.045], "armor_navy_stealth", "weapon_r", bevel_w=0.006))
    p.append(_part("rail_core_beam", "box", [-0.58, -0.78, 0.96], [0.035, 0.64, 0.035], "emissive_cyan", "weapon_r", bevel_w=0.003))
    p.append(_part("rail_fin_1", "box", [-0.58, -0.56, 0.96], [0.09, 0.04, 0.14], "gold_anodized", "weapon_r", bevel_w=0.004))
    p.append(_part("rail_fin_2", "box", [-0.58, -0.68, 0.96], [0.09, 0.04, 0.14], "gold_anodized", "weapon_r", bevel_w=0.004))
    p.append(_part("rail_fin_3", "box", [-0.58, -0.80, 0.96], [0.09, 0.04, 0.14], "gold_anodized", "weapon_r", bevel_w=0.004))
    p.append(_part("rail_muzzle", "box", [-0.58, -1.20, 0.96], [0.09, 0.10, 0.13], "crimson_accent", "weapon_r", bevel_w=0.006))
    return p


def _build_spider_kumo():
    p = []
    # Pelvis & lower chassis
    p.append(_part("kumo_belly_core", "cylinder", [0.0, 0.0, 0.56], [0.68, 0.68, 0.22], "gunmetal_brushed", "pelvis", bevel_w=0.015))
    p.append(_part("kumo_gyro_ring", "torus", [0.0, 0.0, 0.58], [0.76, 0.76, 0.16], "gold_anodized", "pelvis", bevel_w=0.0))
    p.append(_part("kumo_belly_skid", "box", [0.0, 0.0, 0.44], [0.46, 0.52, 0.08], "armor_navy_stealth", "pelvis", bevel_w=0.01))
    p.append(_part("kumo_rear_reactor", "box", [0.0, 0.44, 0.68], [0.42, 0.28, 0.26], "armor_navy_stealth", "pelvis", bevel_w=0.015))
    p.append(_part("kumo_reactor_cell", "cylinder", [0.12, 0.54, 0.70], [0.09, 0.09, 0.20], "emissive_amber", "pelvis", [1.5708, 0.0, 0.0], 0.004, mirror_x=True))
    p.append(_part("kumo_socket_front", "cylinder", [0.40, -0.28, 0.58], [0.16, 0.16, 0.14], "gunmetal_brushed", "pelvis", [0.0, 1.5708, 0.52], 0.008, mirror_x=True))
    p.append(_part("kumo_socket_rear", "cylinder", [0.40, 0.28, 0.58], [0.16, 0.16, 0.14], "gunmetal_brushed", "pelvis", [0.0, 1.5708, -0.52], 0.008, mirror_x=True))

    # Octagonal armored dome (torso)
    p.append(_part("kumo_dome_base", "cylinder", [0.0, 0.0, 0.74], [0.84, 0.84, 0.24], "armor_navy_stealth", "torso", bevel_w=0.016))
    p.append(_part("kumo_dome_cap", "cylinder", [0.0, 0.0, 0.94], [0.58, 0.58, 0.18], "armor_white_panel", "torso", bevel_w=0.018))
    p.append(_part("kumo_dome_hatch", "cylinder", [0.0, 0.02, 1.05], [0.32, 0.32, 0.07], "gunmetal_brushed", "torso", bevel_w=0.008))
    p.append(_part("kumo_hatch_ring", "torus", [0.0, 0.02, 1.07], [0.28, 0.28, 0.06], "crimson_accent", "torso", bevel_w=0.0))
    p.append(_part("kumo_dorsal_spine", "wedge", [0.0, 0.18, 1.06], [0.14, 0.44, 0.14], "armor_navy_stealth", "torso", bevel_w=0.008))
    p.append(_part("kumo_comms_mast", "cylinder", [0.0, 0.34, 1.24], [0.025, 0.025, 0.34], "gold_anodized", "torso", [-0.15, 0.0, 0.0], 0.002))
    p.append(_part("kumo_beacon_tip", "sphere", [0.0, 0.36, 1.41], [0.045, 0.045, 0.045], "emissive_magenta", "torso", bevel_w=0.0))
    p.append(_part("kumo_facet_front", "wedge", [0.26, -0.34, 0.86], [0.28, 0.16, 0.22], "armor_white_panel", "torso", [0.22, 0.0, -0.58], 0.012, mirror_x=True))
    p.append(_part("kumo_facet_side", "wedge", [0.42, 0.0, 0.86], [0.34, 0.16, 0.22], "armor_white_panel", "torso", [0.0, -0.25, 1.5708], 0.012, mirror_x=True))
    p.append(_part("kumo_facet_rear", "wedge", [0.26, 0.34, 0.86], [0.28, 0.16, 0.22], "armor_navy_stealth", "torso", [-0.22, 0.0, -2.56], 0.012, mirror_x=True))
    p.append(_part("kumo_dome_louver", "box", [0.32, 0.16, 0.96], [0.12, 0.22, 0.05], "gunmetal_brushed", "torso", [0.0, 0.25, 0.0], 0.004, mirror_x=True))
    p.append(_part("kumo_dome_strip", "box", [0.34, -0.14, 0.92], [0.04, 0.24, 0.03], "emissive_cyan", "torso", [0.0, 0.22, -0.45], 0.002, mirror_x=True))
    p.append(_part("kumo_dome_rib", "box", [0.22, 0.0, 1.04], [0.06, 0.42, 0.05], "gold_anodized", "torso", [0.0, 0.18, 0.0], 0.004, mirror_x=True))
    p.append(_part("kumo_dome_vent_rear", "box", [0.20, 0.38, 0.90], [0.10, 0.08, 0.08], "crimson_accent", "torso", [-0.25, 0.0, 0.0], 0.004, mirror_x=True))
    p.append(_part("kumo_sensor_bar", "box", [0.0, -0.38, 0.96], [0.32, 0.06, 0.04], "emissive_cyan", "torso", bevel_w=0.003))
    p.append(_part("kumo_antenna_sub", "cylinder", [0.14, 0.36, 1.18], [0.02, 0.02, 0.22], "gunmetal_brushed", "torso", [-0.15, 0.0, 0.0], 0.002, mirror_x=True))

    # Crimson eye visor (head)
    p.append(_part("kumo_visor_hood", "wedge", [0.0, -0.46, 0.84], [0.42, 0.18, 0.16], "armor_navy_stealth", "head", [0.15, 0.0, 0.0], 0.012))
    p.append(_part("kumo_visor_frame", "box", [0.0, -0.50, 0.76], [0.36, 0.12, 0.12], "gunmetal_brushed", "head", bevel_w=0.008))
    p.append(_part("kumo_eye_main", "sphere", [0.0, -0.56, 0.77], [0.13, 0.08, 0.10], "crimson_accent", "head", bevel_w=0.0))
    p.append(_part("kumo_eye_pupil", "cylinder", [0.0, -0.59, 0.77], [0.06, 0.06, 0.04], "emissive_magenta", "head", [1.5708, 0.0, 0.0], 0.002))
    p.append(_part("kumo_eye_side", "sphere", [0.13, -0.53, 0.77], [0.05, 0.05, 0.05], "emissive_amber", "head", bevel_w=0.0, mirror_x=True))
    p.append(_part("kumo_mandible", "wedge", [0.14, -0.54, 0.64], [0.07, 0.14, 0.08], "gold_anodized", "head", [0.3, 0.0, -0.2], 0.005, mirror_x=True))

    # Twin Rotary Pods (arm_l + weapon_l with mirrorX -> arm_r + weapon_r)
    p.append(_part("kumo_pod_arm", "box", [0.54, -0.14, 0.84], [0.18, 0.12, 0.12], "gunmetal_brushed", "arm_l", bevel_w=0.008, mirror_x=True))
    p.append(_part("kumo_pod_shield", "wedge", [0.64, -0.18, 0.88], [0.10, 0.24, 0.18], "armor_white_panel", "arm_l", bevel_w=0.01, mirror_x=True))
    p.append(_part("kumo_rotary_housing", "cylinder", [0.68, -0.26, 0.84], [0.16, 0.16, 0.26], "armor_navy_stealth", "weapon_l", [1.5708, 0.0, 0.0], 0.008, mirror_x=True))
    p.append(_part("kumo_rotary_ammo", "box", [0.76, -0.18, 0.78], [0.10, 0.18, 0.14], "crimson_accent", "weapon_l", bevel_w=0.008, mirror_x=True))
    p.append(_part("kumo_rotary_collar", "cylinder", [0.68, -0.44, 0.84], [0.13, 0.13, 0.06], "gold_anodized", "weapon_l", [1.5708, 0.0, 0.0], 0.004, mirror_x=True))
    p.append(_part("kumo_barrel_top", "cylinder", [0.68, -0.58, 0.88], [0.032, 0.032, 0.34], "gunmetal_brushed", "weapon_l", [1.5708, 0.0, 0.0], 0.002, mirror_x=True))
    p.append(_part("kumo_barrel_bot_l", "cylinder", [0.72, -0.58, 0.81], [0.032, 0.032, 0.34], "gunmetal_brushed", "weapon_l", [1.5708, 0.0, 0.0], 0.002, mirror_x=True))
    p.append(_part("kumo_barrel_bot_r", "cylinder", [0.64, -0.58, 0.81], [0.032, 0.032, 0.34], "gunmetal_brushed", "weapon_l", [1.5708, 0.0, 0.0], 0.002, mirror_x=True))
    p.append(_part("kumo_pod_laser", "cylinder", [0.68, -0.40, 0.93], [0.03, 0.03, 0.10], "emissive_cyan", "weapon_l", [1.5708, 0.0, 0.0], 0.002, mirror_x=True))

    # 4 Articulated Spider Legs (front pair + rear pair with mirrorX)
    for tag, y_sign in (("front", -1.0), ("rear", 1.0)):
        y_coxa = 0.32 * y_sign
        y_knee = 0.58 * y_sign
        y_foot = 0.72 * y_sign
        z_yaw = -0.52 * y_sign
        p.append(_part(f"kumo_leg_{tag}_coxa", "sphere", [0.46, y_coxa, 0.58], [0.14, 0.14, 0.14], "gunmetal_brushed", "leg_l", bevel_w=0.0, mirror_x=True))
        p.append(_part(f"kumo_leg_{tag}_femur_core", "cylinder", [0.66, (y_coxa + y_knee) * 0.5, 0.74], [0.09, 0.09, 0.44], "gunmetal_brushed", "leg_l", [0.4 * y_sign, 0.85, z_yaw], 0.006, mirror_x=True))
        p.append(_part(f"kumo_leg_{tag}_femur_armor", "wedge", [0.66, (y_coxa + y_knee) * 0.5, 0.80], [0.14, 0.42, 0.12], "armor_white_panel", "leg_l", [0.0, -0.55, z_yaw], 0.012, mirror_x=True))
        p.append(_part(f"kumo_leg_{tag}_piston", "cylinder", [0.62, (y_coxa + y_knee) * 0.5, 0.64], [0.04, 0.04, 0.34], "gold_anodized", "leg_l", [0.3 * y_sign, 0.9, z_yaw], 0.003, mirror_x=True))
        p.append(_part(f"kumo_leg_{tag}_knee", "sphere", [0.86, y_knee, 0.86], [0.13, 0.13, 0.13], "gunmetal_brushed", "leg_l", bevel_w=0.0, mirror_x=True))
        p.append(_part(f"kumo_leg_{tag}_knee_cap", "wedge", [0.92, y_knee, 0.92], [0.12, 0.12, 0.16], "crimson_accent", "leg_l", [0.0, 0.35, z_yaw], 0.008, mirror_x=True))
        p.append(_part(f"kumo_leg_{tag}_tibia_core", "cylinder", [0.96, (y_knee + y_foot) * 0.5, 0.48], [0.08, 0.08, 0.72], "gunmetal_brushed", "leg_l", [-0.15 * y_sign, -0.24, z_yaw], 0.005, mirror_x=True))
        p.append(_part(f"kumo_leg_{tag}_tibia_armor", "box", [1.00, (y_knee + y_foot) * 0.5, 0.54], [0.10, 0.13, 0.46], "armor_navy_stealth", "leg_l", [-0.15 * y_sign, -0.24, z_yaw], 0.01, mirror_x=True))
        p.append(_part(f"kumo_leg_{tag}_tibia_glow", "box", [1.05, (y_knee + y_foot) * 0.5, 0.56], [0.02, 0.04, 0.24], "emissive_cyan", "leg_l", [-0.15 * y_sign, -0.24, z_yaw], 0.002, mirror_x=True))
        p.append(_part(f"kumo_leg_{tag}_foot", "cone", [1.04, y_foot, 0.08], [0.10, 0.10, 0.16], "gunmetal_brushed", "leg_l", [3.14159, 0.0, 0.0], 0.004, mirror_x=True))
    return p


def _build_scifi_drone():
    p = []
    # Landing skids & belly (pelvis)
    p.append(_part("drone_ventral_pod", "box", [0.0, -0.08, 0.36], [0.34, 0.62, 0.14], "armor_navy_stealth", "pelvis", bevel_w=0.012))
    p.append(_part("drone_belly_plate", "wedge", [0.0, -0.44, 0.36], [0.28, 0.24, 0.10], "gunmetal_brushed", "pelvis", [3.14159, 0.0, 0.0], 0.008))
    p.append(_part("drone_skid_rail", "cylinder", [0.34, -0.04, 0.035], [0.05, 0.05, 0.96], "gunmetal_brushed", "pelvis", [1.5708, 0.0, 0.0], 0.004, mirror_x=True))
    p.append(_part("drone_skid_pad_f", "box", [0.34, -0.46, 0.03], [0.07, 0.14, 0.06], "gold_anodized", "pelvis", bevel_w=0.004, mirror_x=True))
    p.append(_part("drone_skid_pad_r", "box", [0.34, 0.38, 0.03], [0.07, 0.14, 0.06], "gold_anodized", "pelvis", bevel_w=0.004, mirror_x=True))
    p.append(_part("drone_strut_f", "cylinder", [0.27, -0.26, 0.20], [0.035, 0.035, 0.34], "gunmetal_brushed", "pelvis", [0.0, -0.45, 0.0], 0.003, mirror_x=True))
    p.append(_part("drone_strut_r", "cylinder", [0.27, 0.20, 0.20], [0.035, 0.035, 0.34], "gunmetal_brushed", "pelvis", [0.0, -0.45, 0.0], 0.003, mirror_x=True))

    # Recon fuselage & fins (torso)
    p.append(_part("drone_chassis_main", "box", [0.0, 0.0, 0.56], [0.46, 1.08, 0.24], "armor_navy_stealth", "torso", bevel_w=0.02))
    p.append(_part("drone_carapace_top", "wedge", [0.0, -0.10, 0.72], [0.40, 0.88, 0.14], "armor_white_panel", "torso", bevel_w=0.014))
    p.append(_part("drone_nose_cone", "wedge", [0.0, -0.72, 0.54], [0.38, 0.42, 0.20], "armor_white_panel", "torso", bevel_w=0.014))
    p.append(_part("drone_nose_tip", "box", [0.0, -0.94, 0.49], [0.16, 0.08, 0.08], "crimson_accent", "torso", bevel_w=0.006))
    p.append(_part("drone_spine_crest", "box", [0.0, 0.16, 0.80], [0.09, 0.56, 0.08], "armor_navy_stealth", "torso", bevel_w=0.006))
    p.append(_part("drone_satcom_dome", "sphere", [0.0, -0.12, 0.82], [0.22, 0.28, 0.09], "armor_white_panel", "torso", bevel_w=0.0))
    p.append(_part("drone_exhaust_shroud", "cylinder", [0.0, 0.62, 0.56], [0.24, 0.18, 0.22], "gunmetal_brushed", "torso", [1.5708, 0.0, 0.0], 0.01))
    p.append(_part("drone_exhaust_glow", "cylinder", [0.0, 0.71, 0.56], [0.15, 0.11, 0.05], "emissive_amber", "torso", [1.5708, 0.0, 0.0], 0.003))
    p.append(_part("drone_intake_cheek", "box", [0.26, -0.26, 0.56], [0.10, 0.42, 0.16], "gunmetal_brushed", "torso", [0.0, 0.0, -0.1], 0.01, mirror_x=True))
    p.append(_part("drone_intake_stripe", "box", [0.31, -0.26, 0.58], [0.02, 0.30, 0.03], "emissive_cyan", "torso", [0.0, 0.0, -0.1], 0.002, mirror_x=True))
    p.append(_part("drone_tail_boom", "box", [0.18, 0.74, 0.60], [0.09, 0.54, 0.10], "armor_navy_stealth", "torso", bevel_w=0.008, mirror_x=True))
    p.append(_part("drone_tail_fin", "wedge", [0.24, 0.90, 0.76], [0.04, 0.26, 0.24], "armor_white_panel", "torso", [0.0, 0.36, 0.0], 0.006, mirror_x=True))
    p.append(_part("drone_tail_fin_tip", "box", [0.29, 0.94, 0.88], [0.03, 0.16, 0.04], "crimson_accent", "torso", [0.0, 0.36, 0.0], 0.003, mirror_x=True))
    p.append(_part("drone_h_stab", "wedge", [0.32, 0.86, 0.58], [0.24, 0.18, 0.04], "armor_navy_stealth", "torso", [0.0, 0.0, 1.5708], 0.004, mirror_x=True))
    p.append(_part("drone_canopy_trim", "box", [0.14, -0.52, 0.64], [0.04, 0.34, 0.04], "gold_anodized", "torso", [0.18, 0.0, -0.18], 0.003, mirror_x=True))
    p.append(_part("drone_dorsal_blade", "wedge", [0.0, 0.36, 0.88], [0.03, 0.22, 0.12], "gold_anodized", "torso", bevel_w=0.003))
    p.append(_part("drone_belly_sensor", "cylinder", [0.0, -0.22, 0.29], [0.10, 0.10, 0.04], "emissive_cyan", "pelvis", bevel_w=0.002))
    p.append(_part("drone_belly_fin", "wedge", [0.12, 0.16, 0.32], [0.03, 0.26, 0.08], "armor_navy_stealth", "pelvis", [3.14159, 0.0, 0.0], 0.003, mirror_x=True))

    # Sensor gimbal (head)
    p.append(_part("drone_gimbal_mount", "cylinder", [0.0, -0.76, 0.40], [0.16, 0.16, 0.08], "gunmetal_brushed", "head", bevel_w=0.006))
    p.append(_part("drone_gimbal_yoke", "box", [0.0, -0.78, 0.32], [0.22, 0.12, 0.12], "armor_navy_stealth", "head", bevel_w=0.008))
    p.append(_part("drone_gimbal_ball", "sphere", [0.0, -0.82, 0.28], [0.19, 0.19, 0.19], "gunmetal_brushed", "head", bevel_w=0.0))
    p.append(_part("drone_optic_hood", "box", [0.0, -0.89, 0.32], [0.14, 0.08, 0.05], "armor_white_panel", "head", bevel_w=0.004))
    p.append(_part("drone_optic_main", "cylinder", [-0.035, -0.92, 0.28], [0.075, 0.075, 0.04], "emissive_cyan", "head", [1.5708, 0.0, 0.0], 0.003))
    p.append(_part("drone_optic_ir", "cylinder", [0.05, -0.91, 0.27], [0.045, 0.045, 0.04], "emissive_amber", "head", [1.5708, 0.0, 0.0], 0.002))
    p.append(_part("drone_laser_pod", "cylinder", [0.0, -0.88, 0.22], [0.03, 0.03, 0.08], "gold_anodized", "head", [1.5708, 0.0, 0.0], 0.002))

    # Twin-rotor VTOL nacelles (wings with mirrorX)
    p.append(_part("drone_wing_pylon", "box", [0.46, 0.02, 0.62], [0.44, 0.26, 0.08], "armor_white_panel", "wings", [0.0, -0.06, -0.14], 0.01, mirror_x=True))
    p.append(_part("drone_wing_spar", "box", [0.48, 0.04, 0.66], [0.42, 0.09, 0.05], "gunmetal_brushed", "wings", [0.0, -0.06, -0.14], 0.005, mirror_x=True))
    p.append(_part("drone_nacelle_pod", "cylinder", [0.76, -0.02, 0.64], [0.16, 0.16, 0.34], "armor_navy_stealth", "wings", [1.5708, 0.0, 0.0], 0.01, mirror_x=True))
    p.append(_part("drone_rotor_shroud", "torus", [0.84, -0.02, 0.66], [0.58, 0.58, 0.14], "armor_white_panel", "wings", bevel_w=0.0, mirror_x=True))
    p.append(_part("drone_shroud_ring", "torus", [0.84, -0.02, 0.69], [0.54, 0.54, 0.06], "crimson_accent", "wings", bevel_w=0.0, mirror_x=True))
    p.append(_part("drone_shroud_strut_f", "box", [0.84, -0.16, 0.66], [0.04, 0.24, 0.04], "gunmetal_brushed", "wings", bevel_w=0.003, mirror_x=True))
    p.append(_part("drone_shroud_strut_r", "box", [0.84, 0.12, 0.66], [0.04, 0.24, 0.04], "gunmetal_brushed", "wings", bevel_w=0.003, mirror_x=True))
    p.append(_part("drone_shroud_strut_l", "box", [0.68, -0.02, 0.66], [0.26, 0.04, 0.04], "gunmetal_brushed", "wings", bevel_w=0.003, mirror_x=True))
    p.append(_part("drone_shroud_strut_o", "box", [1.00, -0.02, 0.66], [0.24, 0.04, 0.04], "gunmetal_brushed", "wings", bevel_w=0.003, mirror_x=True))
    p.append(_part("drone_rotor_hub", "cone", [0.84, -0.02, 0.69], [0.11, 0.11, 0.12], "gold_anodized", "wings", bevel_w=0.004, mirror_x=True))
    p.append(_part("drone_rotor_blade_a", "box", [0.84, -0.02, 0.67], [0.46, 0.07, 0.018], "gunmetal_brushed", "wings", [0.14, 0.0, 0.45], 0.003, mirror_x=True))
    p.append(_part("drone_rotor_blade_b", "box", [0.84, -0.02, 0.67], [0.46, 0.07, 0.018], "gunmetal_brushed", "wings", [0.14, 0.0, 2.02], 0.003, mirror_x=True))
    p.append(_part("drone_rotor_blade_c", "box", [0.84, -0.02, 0.67], [0.46, 0.07, 0.018], "gunmetal_brushed", "wings", [0.14, 0.0, 1.24], 0.003, mirror_x=True))
    p.append(_part("drone_nacelle_vent", "box", [0.76, 0.14, 0.65], [0.10, 0.06, 0.08], "emissive_amber", "wings", bevel_w=0.003, mirror_x=True))
    p.append(_part("drone_nav_fin", "wedge", [1.14, 0.02, 0.72], [0.04, 0.18, 0.14], "armor_navy_stealth", "wings", bevel_w=0.004, mirror_x=True))
    p.append(_part("drone_nav_light", "sphere", [1.15, -0.06, 0.72], [0.04, 0.04, 0.04], "emissive_magenta", "wings", bevel_w=0.0, mirror_x=True))

    # Twin under-wing micro-missile pods (weapon_l with mirrorX -> weapon_r)
    p.append(_part("drone_hardpoint", "box", [0.50, -0.06, 0.50], [0.06, 0.18, 0.10], "gunmetal_brushed", "weapon_l", bevel_w=0.004, mirror_x=True))
    p.append(_part("drone_pod_body", "cylinder", [0.50, -0.10, 0.41], [0.11, 0.11, 0.34], "armor_navy_stealth", "weapon_l", [1.5708, 0.0, 0.0], 0.006, mirror_x=True))
    p.append(_part("drone_pod_band", "cylinder", [0.50, -0.20, 0.41], [0.12, 0.12, 0.05], "gold_anodized", "weapon_l", [1.5708, 0.0, 0.0], 0.003, mirror_x=True))
    p.append(_part("drone_missile_cap", "cone", [0.50, -0.30, 0.41], [0.09, 0.09, 0.10], "crimson_accent", "weapon_l", [-1.5708, 0.0, 0.0], 0.003, mirror_x=True))
    p.append(_part("drone_pod_nozzle", "cone", [0.50, 0.09, 0.41], [0.08, 0.08, 0.08], "gunmetal_brushed", "weapon_l", [1.5708, 0.0, 0.0], 0.003, mirror_x=True))
    return p


_PRESET_BUILDERS = {
    "mecha_raijin": _build_mecha_raijin,
    "spider_kumo": _build_spider_kumo,
    "scifi_drone": _build_scifi_drone,
}


def generate_preset_parts(preset_name):
    """Return deterministic declarative parts list for one of the 3 built-in presets."""
    if preset_name not in _PRESET_BUILDERS:
        raise ValueError(f"Unknown preset: {preset_name}")
    return _PRESET_BUILDERS[preset_name]()
