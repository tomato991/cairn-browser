# SPDX-License-Identifier: MIT
# Clean-room Blender background worker for @cairn/3d-studio.
# Communicates strictly via structured JSON payload files over process boundaries.

import importlib.util
import json
import math
import os
import sys
import tempfile
import time

JSON_START = "CAIRN_BLENDER_JSON_START"
JSON_END = "CAIRN_BLENDER_JSON_END"
MAX_SCENE_OBJECTS = 500
MAX_ASSEMBLY_PARTS = 320

ASSEMBLY_PRIMITIVES = frozenset({"box", "cylinder", "cone", "sphere", "torus", "wedge"})
ASSEMBLY_RIG_GROUPS = (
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
)
RIG_GROUP_PARENTS = {
    "pelvis": "assembly_root",
    "torso": "pelvis",
    "head": "torso",
    "arm_l": "torso",
    "arm_r": "torso",
    "wings": "torso",
    "weapon_l": "arm_l",
    "weapon_r": "arm_r",
    "leg_l": "pelvis",
    "leg_r": "pelvis",
}

PBR_PRESETS = {
    "armor_white_panel": {
        "base_color": (0.88, 0.90, 0.93, 1.0),
        "metallic": 0.15,
        "roughness": 0.28,
        "bump_strength": 0.04,
    },
    "armor_navy_stealth": {
        "base_color": (0.06, 0.09, 0.16, 1.0),
        "metallic": 0.45,
        "roughness": 0.34,
        "bump_strength": 0.05,
    },
    "gunmetal_brushed": {
        "base_color": (0.16, 0.18, 0.21, 1.0),
        "metallic": 0.85,
        "roughness": 0.28,
        "bump_strength": 0.06,
    },
    "gold_anodized": {
        "base_color": (0.85, 0.64, 0.18, 1.0),
        "metallic": 0.92,
        "roughness": 0.22,
        "bump_strength": 0.03,
    },
    "crimson_accent": {
        "base_color": (0.78, 0.08, 0.10, 1.0),
        "metallic": 0.35,
        "roughness": 0.26,
        "bump_strength": 0.04,
    },
    "emissive_cyan": {
        "base_color": (0.05, 0.85, 1.0, 1.0),
        "metallic": 0.10,
        "roughness": 0.15,
        "emission": (0.05, 0.85, 1.0, 1.0),
        "emission_strength": 6.0,
        "bump_strength": 0.0,
    },
    "emissive_magenta": {
        "base_color": (1.0, 0.12, 0.65, 1.0),
        "metallic": 0.10,
        "roughness": 0.15,
        "emission": (1.0, 0.12, 0.65, 1.0),
        "emission_strength": 6.0,
        "bump_strength": 0.0,
    },
    "emissive_amber": {
        "base_color": (1.0, 0.62, 0.06, 1.0),
        "metallic": 0.10,
        "roughness": 0.15,
        "emission": (1.0, 0.62, 0.06, 1.0),
        "emission_strength": 5.5,
        "bump_strength": 0.0,
    },
}


def emit_json(payload, sentinel_nonce=None):
    suffix = f"_{sentinel_nonce}" if sentinel_nonce else ""
    sys.stdout.write(
        f"\n{JSON_START}{suffix}\n{json.dumps(payload, separators=(',', ':'))}\n{JSON_END}{suffix}\n"
    )
    sys.stdout.flush()


def parse_payload_path(argv):
    if "--" not in argv:
        raise ValueError("Missing '-- <payload.json>' argument separator")
    idx = argv.index("--")
    if idx + 1 >= len(argv) or not argv[idx + 1]:
        raise ValueError("Missing payload JSON path after '--'")
    return argv[idx + 1]


def open_blend_safe(bpy, blend_path, require_exists=True):
    exists = os.path.exists(blend_path)
    if require_exists and not exists:
        raise FileNotFoundError(f"Blend file does not exist: {os.path.basename(blend_path)}")
    if exists:
        bpy.ops.wm.open_mainfile(
            filepath=blend_path,
            load_ui=False,
            use_scripts=False,
        )
    return exists


def save_blend(bpy, blend_path):
    parent = os.path.dirname(blend_path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    bpy.context.preferences.filepaths.save_version = 0
    fd, tmp_blend = tempfile.mkstemp(
        dir=parent or ".", prefix=".cairn_", suffix=".blend"
    )
    os.close(fd)
    try:
        bpy.ops.wm.save_as_mainfile(filepath=tmp_blend)
        if not os.path.exists(tmp_blend) or os.path.getsize(tmp_blend) == 0:
            raise RuntimeError("save_as_mainfile did not produce output file")
        os.replace(tmp_blend, blend_path)
    finally:
        if os.path.lexists(tmp_blend):
            os.remove(tmp_blend)


def vec3_list(values):
    return [round(float(values[0]), 6), round(float(values[1]), 6), round(float(values[2]), 6)]


def handle_scene_info(bpy, params):
    blend_path = params["blendPath"]
    open_blend_safe(bpy, blend_path, require_exists=True)
    scene = bpy.context.scene
    objects = []
    all_objects = list(bpy.data.objects)
    for obj in all_objects[:MAX_SCENE_OBJECTS]:
        vertex_count = 0
        polygon_count = 0
        if obj.type == "MESH" and obj.data is not None:
            vertex_count = len(obj.data.vertices)
            polygon_count = len(obj.data.polygons)
        material_names = []
        if hasattr(obj.data, "materials") and obj.data is not None:
            material_names = [mat.name for mat in obj.data.materials if mat is not None]
        objects.append(
            {
                "name": obj.name,
                "type": obj.type,
                "location": vec3_list(obj.location),
                "rotationEuler": vec3_list(obj.rotation_euler),
                "scale": vec3_list(obj.scale),
                "dimensions": vec3_list(obj.dimensions),
                "materialNames": material_names,
                "vertexCount": vertex_count,
                "polygonCount": polygon_count,
            }
        )

    return {
        "ok": True,
        "action": "scene_info",
        "sceneName": scene.name,
        "renderEngine": scene.render.engine,
        "objectCount": len(all_objects),
        "truncated": len(all_objects) > MAX_SCENE_OBJECTS,
        "objects": objects,
        "materials": [mat.name for mat in bpy.data.materials],
        "cameras": [obj.name for obj in all_objects if obj.type == "CAMERA"],
        "lights": [obj.name for obj in all_objects if obj.type == "LIGHT"],
    }


def handle_create_primitive(bpy, params):
    blend_path = params["blendPath"]
    existed = open_blend_safe(bpy, blend_path, require_exists=False)
    if not existed:
        default_cube = bpy.data.objects.get("Cube")
        if default_cube is not None and params.get("name") != "Cube":
            bpy.data.objects.remove(default_cube, do_unlink=True)

    primitive = params["primitive"]
    location = tuple(params.get("location", [0.0, 0.0, 0.0]))
    rotation = tuple(params.get("rotationEuler", [0.0, 0.0, 0.0]))
    scale = tuple(params.get("scale", [1.0, 1.0, 1.0]))
    size = float(params.get("size", 2.0))
    radius = float(params.get("radius", 1.0))
    depth = float(params.get("depth", 2.0))
    minor_radius = float(params.get("minorRadius", 0.25))
    segments = int(params.get("segments", 32))
    rings = int(params.get("rings", 16))

    if primitive == "cube":
        bpy.ops.mesh.primitive_cube_add(size=size, location=location, rotation=rotation)
    elif primitive == "uv_sphere":
        bpy.ops.mesh.primitive_uv_sphere_add(
            segments=segments,
            ring_count=rings,
            radius=radius,
            location=location,
            rotation=rotation,
        )
    elif primitive == "ico_sphere":
        subdivisions = max(1, min(5, int(params.get("subdivisions", 2))))
        bpy.ops.mesh.primitive_ico_sphere_add(
            subdivisions=subdivisions,
            radius=radius,
            location=location,
            rotation=rotation,
        )
    elif primitive == "cylinder":
        bpy.ops.mesh.primitive_cylinder_add(
            vertices=segments,
            radius=radius,
            depth=depth,
            location=location,
            rotation=rotation,
        )
    elif primitive == "cone":
        bpy.ops.mesh.primitive_cone_add(
            vertices=segments,
            radius1=radius,
            radius2=0.0,
            depth=depth,
            location=location,
            rotation=rotation,
        )
    elif primitive == "torus":
        bpy.ops.mesh.primitive_torus_add(
            major_segments=segments,
            minor_segments=rings,
            major_radius=radius,
            minor_radius=minor_radius,
            location=location,
            rotation=rotation,
        )
    elif primitive == "plane":
        bpy.ops.mesh.primitive_plane_add(size=size, location=location, rotation=rotation)
    else:
        raise ValueError(f"Unsupported primitive: {primitive}")

    obj = bpy.context.active_object
    if obj is None:
        raise RuntimeError("Blender did not create an active primitive object")

    obj.scale = scale
    requested_name = params.get("name")
    if requested_name:
        existing = bpy.data.objects.get(requested_name)
        if existing is not None and existing != obj:
            bpy.data.objects.remove(existing, do_unlink=True)
        obj.name = requested_name

    save_blend(bpy, blend_path)
    vertex_count = len(obj.data.vertices) if obj.type == "MESH" and obj.data else 0
    polygon_count = len(obj.data.polygons) if obj.type == "MESH" and obj.data else 0

    return {
        "ok": True,
        "action": "create_primitive",
        "createdNewFile": not existed,
        "objectName": obj.name,
        "primitive": primitive,
        "location": vec3_list(obj.location),
        "rotationEuler": vec3_list(obj.rotation_euler),
        "scale": vec3_list(obj.scale),
        "vertexCount": vertex_count,
        "polygonCount": polygon_count,
    }


def handle_transform(bpy, params):
    blend_path = params["blendPath"]
    open_blend_safe(bpy, blend_path, require_exists=True)
    object_name = params["objectName"]
    obj = bpy.data.objects.get(object_name)
    if obj is None:
        raise KeyError(f"Object not found: {object_name}")

    delta = bool(params.get("delta", False))
    if "location" in params:
        loc = params["location"]
        if delta:
            obj.location = (
                obj.location[0] + loc[0],
                obj.location[1] + loc[1],
                obj.location[2] + loc[2],
            )
        else:
            obj.location = tuple(loc)

    if "rotationEuler" in params:
        rot = params["rotationEuler"]
        if delta:
            obj.rotation_euler = (
                obj.rotation_euler[0] + rot[0],
                obj.rotation_euler[1] + rot[1],
                obj.rotation_euler[2] + rot[2],
            )
        else:
            obj.rotation_euler = tuple(rot)

    if "scale" in params:
        scl = params["scale"]
        if delta:
            obj.scale = (
                obj.scale[0] * scl[0],
                obj.scale[1] * scl[1],
                obj.scale[2] * scl[2],
            )
        else:
            obj.scale = tuple(scl)

    save_blend(bpy, blend_path)
    return {
        "ok": True,
        "action": "transform",
        "objectName": obj.name,
        "location": vec3_list(obj.location),
        "rotationEuler": vec3_list(obj.rotation_euler),
        "scale": vec3_list(obj.scale),
    }


def handle_assign_pbr(bpy, params):
    blend_path = params["blendPath"]
    open_blend_safe(bpy, blend_path, require_exists=True)
    object_name = params["objectName"]
    obj = bpy.data.objects.get(object_name)
    if obj is None:
        raise KeyError(f"Object not found: {object_name}")
    if obj.data is None or not hasattr(obj.data, "materials"):
        raise TypeError(f"Object '{object_name}' does not support materials")

    mat_name = params.get("materialName") or f"{obj.name}_Material"
    mat = bpy.data.materials.get(mat_name)
    if mat is None:
        mat = bpy.data.materials.new(name=mat_name)
    mat.use_nodes = True

    nodes = mat.node_tree.nodes
    bsdf = None
    for node in nodes:
        if node.type == "BSDF_PRINCIPLED":
            bsdf = node
            break
    if bsdf is None:
        nodes.clear()
        output_node = nodes.new(type="ShaderNodeOutputMaterial")
        bsdf = nodes.new(type="ShaderNodeBsdfPrincipled")
        mat.node_tree.links.new(bsdf.outputs["BSDF"], output_node.inputs["Surface"])

    base_color = params.get("baseColor", [0.8, 0.8, 0.8, 1.0])
    if len(base_color) == 3:
        base_color = [base_color[0], base_color[1], base_color[2], 1.0]
    metallic = float(params.get("metallic", 0.0))
    roughness = float(params.get("roughness", 0.5))

    bsdf.inputs["Base Color"].default_value = tuple(base_color)
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness

    if "emissiveColor" in params:
        emissive = params["emissiveColor"]
        emissive_rgba = (emissive[0], emissive[1], emissive[2], 1.0)
        if "Emission Color" in bsdf.inputs:
            bsdf.inputs["Emission Color"].default_value = emissive_rgba
        elif "Emission" in bsdf.inputs:
            bsdf.inputs["Emission"].default_value = emissive_rgba

    if "emissiveStrength" in params and "Emission Strength" in bsdf.inputs:
        bsdf.inputs["Emission Strength"].default_value = float(
            params["emissiveStrength"]
        )

    if len(obj.data.materials) == 0:
        obj.data.materials.append(mat)
    else:
        obj.data.materials[0] = mat

    save_blend(bpy, blend_path)
    return {
        "ok": True,
        "action": "assign_pbr",
        "objectName": obj.name,
        "materialName": mat.name,
        "baseColor": [round(float(c), 6) for c in base_color],
        "metallic": round(metallic, 6),
        "roughness": round(roughness, 6),
    }


def handle_export_glb(bpy, params):
    blend_path = params["blendPath"]
    output_path = params["outputPath"]
    open_blend_safe(bpy, blend_path, require_exists=True)

    parent = os.path.dirname(output_path)
    if parent:
        os.makedirs(parent, exist_ok=True)

    selected_only = bool(params.get("selectedOnly", False))
    object_names = params.get("objectNames")
    if selected_only and isinstance(object_names, list):
        bpy.ops.object.select_all(action="DESELECT")
        for name in object_names:
            target = bpy.data.objects.get(name)
            if target is None:
                raise KeyError(f"Object not found for export: {name}")
            target.select_set(True)

    bpy.ops.export_scene.gltf(
        filepath=output_path,
        export_format="GLB",
        use_selection=selected_only,
        export_apply=bool(params.get("applyModifiers", True)),
    )

    if not os.path.exists(output_path):
        raise RuntimeError("GLB export did not produce output file")

    return {
        "ok": True,
        "action": "export_glb",
        "bytes": os.path.getsize(output_path),
        "objectCount": len(bpy.data.objects),
    }


def resolve_render_engine(bpy, requested_engine):
    scene = bpy.context.scene
    candidates = {
        "EEVEE": ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"),
        "WORKBENCH": ("BLENDER_WORKBENCH",),
        "CYCLES": ("CYCLES",),
    }.get(requested_engine, ())
    if not candidates:
        raise ValueError(f"Requested render engine unavailable: {requested_engine}")

    prev_engine = scene.render.engine
    try:
        for candidate in candidates:
            try:
                scene.render.engine = candidate
                return candidate
            except (TypeError, ValueError):
                continue
    finally:
        try:
            scene.render.engine = prev_engine
        except (TypeError, ValueError):
            pass

    raise ValueError(f"Requested render engine unavailable: {requested_engine}")


def handle_render_preview(bpy, params):
    from mathutils import Vector

    blend_path = params["blendPath"]
    output_path = params["outputPath"]
    open_blend_safe(bpy, blend_path, require_exists=True)

    parent = os.path.dirname(output_path)
    if parent:
        os.makedirs(parent, exist_ok=True)

    scene = bpy.context.scene
    requested_engine = params.get("engine", "EEVEE")
    resolved_engine = resolve_render_engine(bpy, requested_engine)
    width = int(params.get("width", 640))
    height = int(params.get("height", 480))
    samples = int(params.get("samples", 16))

    camera = scene.camera
    if camera is None:
        cam_data = bpy.data.cameras.new(name="CairnPreviewCamera")
        camera = bpy.data.objects.new(name="CairnPreviewCamera", object_data=cam_data)
        scene.collection.objects.link(camera)
        camera.location = (4.0, -4.0, 3.0)
        scene.camera = camera

    if "cameraLocation" in params:
        camera.location = tuple(params["cameraLocation"])

    if "cameraTarget" in params:
        target_vec = Vector(params["cameraTarget"])
        direction = target_vec - camera.location
        if direction.length > 1e-6:
            camera.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    elif "cameraLocation" in params:
        direction = Vector((0.0, 0.0, 0.0)) - camera.location
        if direction.length > 1e-6:
            camera.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()

    scene.render.engine = resolved_engine
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.filepath = output_path

    if resolved_engine in ("BLENDER_EEVEE", "BLENDER_EEVEE_NEXT") and hasattr(
        scene, "eevee"
    ):
        scene.eevee.taa_render_samples = samples
    elif resolved_engine == "CYCLES" and hasattr(scene, "cycles"):
        scene.cycles.samples = samples

    bpy.ops.render.render(write_still=True)
    if not os.path.exists(output_path):
        raise RuntimeError("Render did not produce output PNG")

    return {
        "ok": True,
        "action": "render_preview",
        "engine": requested_engine,
        "resolvedEngine": resolved_engine,
        "width": width,
        "height": height,
        "samples": samples,
        "bytes": os.path.getsize(output_path),
    }


def _load_assembly_presets_module():
    presets_path = os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "assembly-presets.py"
    )
    spec = importlib.util.spec_from_file_location("cairn_assembly_presets", presets_path)
    if spec is None or spec.loader is None:
        raise ImportError(f"Unable to load assembly presets module: {presets_path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def clear_default_scene(bpy):
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for mesh in list(bpy.data.meshes):
        if mesh.users == 0:
            bpy.data.meshes.remove(mesh)
    for mat in list(bpy.data.materials):
        if mat.users == 0:
            bpy.data.materials.remove(mat)
    for cam in list(bpy.data.cameras):
        if cam.users == 0:
            bpy.data.cameras.remove(cam)
    for light in list(bpy.data.lights):
        if light.users == 0:
            bpy.data.lights.remove(light)


def get_or_create_pbr_preset(bpy, preset_name):
    if preset_name not in PBR_PRESETS:
        raise ValueError(f"Unsupported material preset: {preset_name}")
    mat = bpy.data.materials.get(preset_name)
    if mat is not None:
        return mat

    spec = PBR_PRESETS[preset_name]
    mat = bpy.data.materials.new(name=preset_name)
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    links = mat.node_tree.links
    nodes.clear()

    output_node = nodes.new(type="ShaderNodeOutputMaterial")
    bsdf = nodes.new(type="ShaderNodeBsdfPrincipled")
    links.new(bsdf.outputs["BSDF"], output_node.inputs["Surface"])

    bsdf.inputs["Base Color"].default_value = spec["base_color"]
    bsdf.inputs["Metallic"].default_value = spec["metallic"]
    bsdf.inputs["Roughness"].default_value = spec["roughness"]

    if "emission" in spec:
        if "Emission Color" in bsdf.inputs:
            bsdf.inputs["Emission Color"].default_value = spec["emission"]
        elif "Emission" in bsdf.inputs:
            bsdf.inputs["Emission"].default_value = spec["emission"]
        if "Emission Strength" in bsdf.inputs:
            bsdf.inputs["Emission Strength"].default_value = spec["emission_strength"]

    bump_strength = spec.get("bump_strength", 0.0)
    if bump_strength > 0.0:
        noise = nodes.new(type="ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = 28.0
        noise.inputs["Detail"].default_value = 4.0
        bump = nodes.new(type="ShaderNodeBump")
        bump.inputs["Strength"].default_value = bump_strength
        bump.inputs["Distance"].default_value = 0.005
        links.new(noise.outputs["Fac"], bump.inputs["Height"])
        links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])

    return mat


def _build_torus_bmesh(bm, major_seg=24, minor_seg=12, major_r=0.38, minor_r=0.12):
    rings = []
    for i in range(major_seg):
        theta = (2.0 * math.pi * i) / major_seg
        cos_t = math.cos(theta)
        sin_t = math.sin(theta)
        ring = []
        for j in range(minor_seg):
            phi = (2.0 * math.pi * j) / minor_seg
            r = major_r + minor_r * math.cos(phi)
            x = r * cos_t
            y = r * sin_t
            z = minor_r * math.sin(phi)
            ring.append(bm.verts.new((x, y, z)))
        rings.append(ring)

    for i in range(major_seg):
        next_i = (i + 1) % major_seg
        for j in range(minor_seg):
            next_j = (j + 1) % minor_seg
            bm.faces.new(
                (rings[i][j], rings[next_i][j], rings[next_i][next_j], rings[i][next_j])
            )


def _build_wedge_bmesh(bm):
    v0 = bm.verts.new((-0.5, -0.5, -0.5))
    v1 = bm.verts.new((0.5, -0.5, -0.5))
    v2 = bm.verts.new((0.5, 0.5, -0.5))
    v3 = bm.verts.new((-0.5, 0.5, -0.5))
    v4 = bm.verts.new((-0.5, 0.5, 0.5))
    v5 = bm.verts.new((0.5, 0.5, 0.5))
    bm.faces.new((v3, v2, v1, v0))
    bm.faces.new((v2, v3, v4, v5))
    bm.faces.new((v0, v1, v5, v4))
    bm.faces.new((v0, v4, v3))
    bm.faces.new((v1, v2, v5))


def build_part_mesh(bpy, part_name, primitive, scale, bevel):
    import bmesh  # noqa: PLC0415

    if primitive not in ASSEMBLY_PRIMITIVES:
        raise ValueError(f"Unsupported assembly primitive: {primitive}")

    sx, sy, sz = float(scale[0]), float(scale[1]), float(scale[2])
    bm = bmesh.new()
    try:
        if primitive == "box":
            bmesh.ops.create_cube(bm, size=1.0)
        elif primitive == "cylinder":
            bmesh.ops.create_cone(
                bm,
                cap_ends=True,
                cap_tris=False,
                segments=24,
                radius1=0.5,
                radius2=0.5,
                depth=1.0,
            )
        elif primitive == "cone":
            bmesh.ops.create_cone(
                bm,
                cap_ends=True,
                cap_tris=False,
                segments=24,
                radius1=0.5,
                radius2=0.02,
                depth=1.0,
            )
        elif primitive == "sphere":
            bmesh.ops.create_uvsphere(bm, u_segments=20, v_segments=12, radius=0.5)
        elif primitive == "torus":
            _build_torus_bmesh(bm)
        elif primitive == "wedge":
            _build_wedge_bmesh(bm)

        for v in bm.verts:
            v.co.x *= sx
            v.co.y *= sy
            v.co.z *= sz

        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)

        bevel_width = float(bevel.get("width", 0.01))
        bevel_segments = max(1, min(6, int(bevel.get("segments", 2))))
        if bevel_width > 0.0 and primitive in ("box", "cylinder", "cone", "wedge"):
            bm.edges.ensure_lookup_table()
            bm.faces.ensure_lookup_table()
            sharp_edges = [
                edge
                for edge in bm.edges
                if len(edge.link_faces) == 2 and edge.calc_face_angle(0.0) > 0.4
            ]
            if sharp_edges:
                min_dim = min(abs(sx), abs(sy), abs(sz))
                safe_width = min(bevel_width, max(1e-5, min_dim * 0.22))
                bmesh.ops.bevel(
                    bm,
                    geom=sharp_edges,
                    offset=safe_width,
                    offset_type="OFFSET",
                    segments=bevel_segments,
                    profile=0.5,
                    affect="EDGES",
                    clamp_overlap=True,
                )

        for face in bm.faces:
            face.smooth = True

        mesh = bpy.data.meshes.new(name=f"{part_name}_Mesh")
        bm.to_mesh(mesh)
    finally:
        bm.free()

    if hasattr(mesh, "use_auto_smooth"):
        mesh.use_auto_smooth = True
        mesh.auto_smooth_angle = math.radians(35.0)
    mesh.update()
    return mesh


def build_rig_hierarchy(bpy, pivots):
    scene_collection = bpy.context.scene.collection
    root_empty = bpy.data.objects.new(name="assembly_root", object_data=None)
    root_empty.empty_display_type = "PLAIN_AXES"
    root_empty.empty_display_size = 0.15
    root_empty.location = (0.0, 0.0, 0.0)
    scene_collection.objects.link(root_empty)

    nodes = {"assembly_root": root_empty}
    world_positions = {"assembly_root": (0.0, 0.0, 0.0)}

    for group_name in ASSEMBLY_RIG_GROUPS:
        parent_name = RIG_GROUP_PARENTS[group_name]
        parent_obj = nodes[parent_name]
        parent_pos = world_positions[parent_name]
        group_world = tuple(float(c) for c in pivots.get(group_name, (0.0, 0.0, 0.0)))

        empty = bpy.data.objects.new(name=group_name, object_data=None)
        empty.empty_display_type = "PLAIN_AXES"
        empty.empty_display_size = 0.08
        scene_collection.objects.link(empty)
        empty.parent = parent_obj
        empty.matrix_parent_inverse.identity()
        empty.location = (
            group_world[0] - parent_pos[0],
            group_world[1] - parent_pos[1],
            group_world[2] - parent_pos[2],
        )
        nodes[group_name] = empty
        world_positions[group_name] = group_world

    return nodes, world_positions


def merge_and_expand_parts(presets_mod, preset_name, custom_parts):
    merged = []
    name_to_idx = {}

    if preset_name:
        for item in presets_mod.generate_preset_parts(preset_name):
            name_to_idx[item["name"]] = len(merged)
            merged.append(dict(item))

    if custom_parts:
        for item in custom_parts:
            part_copy = dict(item)
            part_name = part_copy["name"]
            if part_name in name_to_idx:
                merged[name_to_idx[part_name]] = part_copy
            else:
                name_to_idx[part_name] = len(merged)
                merged.append(part_copy)

    if not merged:
        raise ValueError("Assembly produced zero parts")

    expanded = presets_mod.expand_mirror_parts(merged)
    if len(expanded) > MAX_ASSEMBLY_PARTS:
        raise ValueError(
            f"Expanded assembly part count {len(expanded)} exceeds MAX_ASSEMBLY_PARTS ({MAX_ASSEMBLY_PARTS})"
        )
    return expanded


def _render_assembly_preview(bpy, created_meshes, preview_path, preview_opts):
    import bmesh  # noqa: PLC0415
    from mathutils import Vector  # noqa: PLC0415

    scene = bpy.context.scene
    min_pt = Vector((float("inf"), float("inf"), float("inf")))
    max_pt = Vector((float("-inf"), float("-inf"), float("-inf")))
    for obj in created_meshes:
        for corner in obj.bound_box:
            world_corner = obj.matrix_world @ Vector(corner)
            min_pt.x = min(min_pt.x, world_corner.x)
            min_pt.y = min(min_pt.y, world_corner.y)
            min_pt.z = min(min_pt.z, world_corner.z)
            max_pt.x = max(max_pt.x, world_corner.x)
            max_pt.y = max(max_pt.y, world_corner.y)
            max_pt.z = max(max_pt.z, world_corner.z)

    center = (min_pt + max_pt) * 0.5
    extent = max_pt - min_pt
    radius = max(extent.length * 0.5, 0.5)

    temp_objects = []
    temp_meshes = []
    temp_materials = []
    temp_cameras = []
    temp_lights = []
    prev_camera = scene.camera
    prev_world = scene.world
    created_world = None

    try:
        cam_data = bpy.data.cameras.new(name="CairnAssemblyCamera")
        temp_cameras.append(cam_data)
        cam_data.lens = 45.0
        cam_data.clip_start = max(0.05, radius * 0.002)
        cam_data.clip_end = max(1000.0, radius * 10.0)
        camera = bpy.data.objects.new(name="CairnAssemblyCamera", object_data=cam_data)
        scene.collection.objects.link(camera)
        temp_objects.append(camera)
        scene.camera = camera

        if "cameraLocation" in preview_opts:
            camera.location = tuple(preview_opts["cameraLocation"])
        else:
            frame_r = radius * 1.155
            camera.location = (
                center.x + frame_r * 1.45,
                center.y - frame_r * 1.85,
                center.z + frame_r * 0.65,
            )

        target = (
            Vector(preview_opts["cameraTarget"])
            if "cameraTarget" in preview_opts
            else center
        )
        direction = target - camera.location
        if direction.length > 1e-6:
            camera.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()

        world = scene.world
        if world is None:
            world = bpy.data.worlds.new(name="CairnStudioWorld")
            scene.world = world
            created_world = world
        world.use_nodes = True
        bg_node = world.node_tree.nodes.get("Background")
        if bg_node is not None:
            bg_node.inputs[0].default_value = (0.025, 0.038, 0.068, 1.0)
            bg_node.inputs[1].default_value = 0.85

        # Subtle dark brushed-metal circular turntable plinth under min_z for contact shadows.
        plinth_r = max(max(extent.x, extent.y, 0.5) * 0.85, radius * 0.72)
        plinth_h = max(0.03, radius * 0.04)
        plinth_bm = bmesh.new()
        try:
            bmesh.ops.create_cone(
                plinth_bm,
                cap_ends=True,
                cap_tris=False,
                segments=48,
                radius1=plinth_r,
                radius2=plinth_r * 0.96,
                depth=plinth_h,
            )
            for face in plinth_bm.faces:
                face.smooth = True
            plinth_mesh = bpy.data.meshes.new(name="CairnPreviewPlinthMesh")
            plinth_bm.to_mesh(plinth_mesh)
        finally:
            plinth_bm.free()
        temp_meshes.append(plinth_mesh)

        plinth_mat = bpy.data.materials.new(name="CairnPreviewPlinthMat")
        temp_materials.append(plinth_mat)
        plinth_mat.use_nodes = True
        p_nodes = plinth_mat.node_tree.nodes
        p_links = plinth_mat.node_tree.links
        p_nodes.clear()
        p_out = p_nodes.new(type="ShaderNodeOutputMaterial")
        p_bsdf = p_nodes.new(type="ShaderNodeBsdfPrincipled")
        p_links.new(p_bsdf.outputs["BSDF"], p_out.inputs["Surface"])
        p_bsdf.inputs["Base Color"].default_value = (0.045, 0.055, 0.075, 1.0)
        p_bsdf.inputs["Metallic"].default_value = 0.82
        p_bsdf.inputs["Roughness"].default_value = 0.34
        p_noise = p_nodes.new(type="ShaderNodeTexNoise")
        p_noise.inputs["Scale"].default_value = 32.0
        p_noise.inputs["Detail"].default_value = 4.0
        p_bump = p_nodes.new(type="ShaderNodeBump")
        p_bump.inputs["Strength"].default_value = 0.03
        p_bump.inputs["Distance"].default_value = 0.004
        p_links.new(p_noise.outputs["Fac"], p_bump.inputs["Height"])
        p_links.new(p_bump.outputs["Normal"], p_bsdf.inputs["Normal"])
        plinth_mesh.materials.append(plinth_mat)

        plinth_obj = bpy.data.objects.new(
            name="CairnPreviewPlinth", object_data=plinth_mesh
        )
        scene.collection.objects.link(plinth_obj)
        temp_objects.append(plinth_obj)
        plinth_obj.location = (
            center.x,
            center.y,
            min_pt.z - plinth_h * 0.5 - 0.002,
        )

        light_specs = (
            (
                "StudioKey",
                (radius * 2.2, -radius * 2.4, radius * 2.6),
                (1.0, 0.96, 0.90),
                200.0 * radius * radius,
            ),
            (
                "StudioFill",
                (-radius * 2.4, -radius * 1.6, radius * 1.2),
                (0.62, 0.80, 1.0),
                85.0 * radius * radius,
            ),
            (
                "StudioRimCyan",
                (-radius * 1.6, radius * 2.2, radius * 1.9),
                (0.30, 0.88, 1.0),
                140.0 * radius * radius,
            ),
            (
                "StudioRimGold",
                (radius * 1.8, radius * 2.0, radius * 1.6),
                (1.0, 0.78, 0.36),
                125.0 * radius * radius,
            ),
        )
        for light_name, loc, color, energy in light_specs:
            ldata = bpy.data.lights.new(name=light_name, type="AREA")
            temp_lights.append(ldata)
            ldata.color = color
            ldata.energy = energy
            ldata.size = radius * 1.5
            if hasattr(ldata, "use_shadow"):
                ldata.use_shadow = light_name == "StudioKey"
            lobj = bpy.data.objects.new(name=light_name, object_data=ldata)
            scene.collection.objects.link(lobj)
            temp_objects.append(lobj)
            lobj.location = (center.x + loc[0], center.y + loc[1], center.z + loc[2])
            ldir = center - lobj.location
            if ldir.length > 1e-6:
                lobj.rotation_euler = ldir.to_track_quat("-Z", "Y").to_euler()

        requested_engine = preview_opts.get("engine", "EEVEE")
        width = int(preview_opts.get("width", 800))
        height = int(preview_opts.get("height", 600))
        samples = int(preview_opts.get("samples", 16))

        scene.render.resolution_x = width
        scene.render.resolution_y = height
        scene.render.resolution_percentage = 100
        scene.render.image_settings.file_format = "PNG"

        parent = os.path.dirname(preview_path)
        if parent:
            os.makedirs(parent, exist_ok=True)

        candidate_engines = (
            ["EEVEE", "WORKBENCH", "CYCLES"]
            if requested_engine == "EEVEE"
            else [requested_engine]
        )
        used_engine = None
        last_err = None
        for eng in candidate_engines:
            fd, tmp_preview = tempfile.mkstemp(
                dir=parent or ".", prefix=".cairn_", suffix=".png"
            )
            os.close(fd)
            scene.render.filepath = tmp_preview
            try:
                resolved = resolve_render_engine(bpy, eng)
                scene.render.engine = resolved
                if resolved in ("BLENDER_EEVEE", "BLENDER_EEVEE_NEXT") and hasattr(
                    scene, "eevee"
                ):
                    eevee = scene.eevee
                    eevee.taa_render_samples = samples
                    if hasattr(eevee, "use_bloom"):
                        eevee.use_bloom = True
                    if hasattr(eevee, "bloom_threshold"):
                        eevee.bloom_threshold = 0.85
                    if hasattr(eevee, "bloom_intensity"):
                        eevee.bloom_intensity = 0.09
                    if hasattr(eevee, "use_gtao"):
                        eevee.use_gtao = True
                    if hasattr(eevee, "use_ssr"):
                        eevee.use_ssr = True
                elif resolved == "CYCLES" and hasattr(scene, "cycles"):
                    scene.cycles.samples = samples
                bpy.ops.render.render(write_still=True)
                if os.path.exists(tmp_preview) and os.path.getsize(tmp_preview) > 0:
                    os.replace(tmp_preview, preview_path)
                    used_engine = resolved
                    break
            except Exception as exc:  # noqa: BLE001
                last_err = exc
            finally:
                if os.path.lexists(tmp_preview):
                    os.remove(tmp_preview)

        if used_engine is None:
            raise RuntimeError(f"Preview render failed: {last_err}")
        return used_engine
    finally:
        scene.camera = prev_camera
        if created_world is not None:
            scene.world = prev_world
            bpy.data.worlds.remove(created_world)
        for obj in temp_objects:
            bpy.data.objects.remove(obj, do_unlink=True)
        for mesh in temp_meshes:
            if mesh.users == 0:
                bpy.data.meshes.remove(mesh)
        for mat in temp_materials:
            if mat.users == 0:
                bpy.data.materials.remove(mat)
        for cam in temp_cameras:
            if cam.users == 0:
                bpy.data.cameras.remove(cam)
        for ldata in temp_lights:
            if ldata.users == 0:
                bpy.data.lights.remove(ldata)


def handle_build_assembly(bpy, params):
    started = time.monotonic()
    presets_mod = _load_assembly_presets_module()

    blend_path = params["blendPath"]
    glb_path = params["glbPath"]
    preview_path = params.get("previewPath")
    preset_name = params.get("preset")
    custom_parts = params.get("parts") or []
    preview_opts = params.get("preview") or {}

    clear_default_scene(bpy)
    expanded_parts = merge_and_expand_parts(presets_mod, preset_name, custom_parts)

    pivots = presets_mod.RIG_GROUP_PIVOTS.get(
        preset_name, {rg: [0.0, 0.0, 0.0] for rg in ASSEMBLY_RIG_GROUPS}
    )
    rig_nodes, rig_world_pos = build_rig_hierarchy(bpy, pivots)
    scene_collection = bpy.context.scene.collection

    created_meshes = []
    for part in expanded_parts:
        mesh = build_part_mesh(
            bpy,
            part["name"],
            part["primitive"],
            part["scale"],
            part["bevel"],
        )
        mat = get_or_create_pbr_preset(bpy, part["material"])
        mesh.materials.append(mat)

        obj = bpy.data.objects.new(name=part["name"], object_data=mesh)
        scene_collection.objects.link(obj)
        rig_group = part.get("rigGroup", "torso")
        parent_obj = rig_nodes.get(rig_group, rig_nodes["assembly_root"])
        parent_world = rig_world_pos.get(rig_group, (0.0, 0.0, 0.0))
        pos = part["pos"]
        obj.parent = parent_obj
        obj.matrix_parent_inverse.identity()
        obj.location = (
            float(pos[0]) - parent_world[0],
            float(pos[1]) - parent_world[1],
            float(pos[2]) - parent_world[2],
        )
        obj.rotation_euler = tuple(float(r) for r in part["rot"])
        obj.scale = (1.0, 1.0, 1.0)
        created_meshes.append(obj)

    bpy.context.view_layer.update()

    total_verts = 0
    total_polys = 0
    total_tris = 0
    for obj in created_meshes:
        mesh = obj.data
        mesh.calc_loop_triangles()
        total_verts += len(mesh.vertices)
        total_polys += len(mesh.polygons)
        total_tris += len(mesh.loop_triangles)

    save_blend(bpy, blend_path)

    glb_parent = os.path.dirname(glb_path)
    if glb_parent:
        os.makedirs(glb_parent, exist_ok=True)
    fd, tmp_glb = tempfile.mkstemp(
        dir=glb_parent or ".", prefix=".cairn_", suffix=".glb"
    )
    os.close(fd)
    try:
        bpy.ops.export_scene.gltf(
            filepath=tmp_glb,
            export_format="GLB",
            use_selection=False,
            export_apply=True,
            export_cameras=False,
            export_lights=False,
        )
        if not os.path.exists(tmp_glb) or os.path.getsize(tmp_glb) == 0:
            raise RuntimeError("GLB export did not produce output file")
        os.replace(tmp_glb, glb_path)
    finally:
        if os.path.lexists(tmp_glb):
            os.remove(tmp_glb)

    preview_bytes = 0
    used_engine = None
    if preview_path:
        used_engine = _render_assembly_preview(
            bpy, created_meshes, preview_path, preview_opts
        )
        preview_bytes = os.path.getsize(preview_path)

    return {
        "ok": True,
        "action": "build_assembly",
        "preset": preset_name,
        "parts": len(created_meshes),
        "verts": total_verts,
        "polys": total_polys,
        "tris": total_tris,
        "glbBytes": os.path.getsize(glb_path),
        "previewBytes": preview_bytes,
        "previewEngine": used_engine,
        "workerElapsedSec": round(time.monotonic() - started, 4),
    }


ACTION_HANDLERS = {
    "scene_info": handle_scene_info,
    "create_primitive": handle_create_primitive,
    "transform": handle_transform,
    "assign_pbr": handle_assign_pbr,
    "export_glb": handle_export_glb,
    "render_preview": handle_render_preview,
    "build_assembly": handle_build_assembly,
}


def main():
    sentinel_nonce = None
    try:
        payload_path = parse_payload_path(sys.argv)
        with open(payload_path, "r", encoding="utf-8") as fh:
            payload = json.load(fh)
        if not isinstance(payload, dict):
            raise ValueError("Payload root must be a JSON object")
        raw_nonce = payload.get("sentinelNonce")
        if (
            not isinstance(raw_nonce, str)
            or len(raw_nonce) < 16
            or not raw_nonce.isalnum()
        ):
            raise ValueError("Missing or invalid sentinelNonce")
        sentinel_nonce = raw_nonce
        action = payload.get("action")
        params = payload.get("params")
        if action not in ACTION_HANDLERS:
            raise ValueError(f"Unknown action: {action}")
        if not isinstance(params, dict):
            raise ValueError("Payload 'params' must be a JSON object")

        import bpy  # noqa: PLC0415

        result = ACTION_HANDLERS[action](bpy, params)
        emit_json(result, sentinel_nonce)
        return 0
    except Exception as exc:  # noqa: BLE001
        emit_json({"ok": False, "error": str(exc)}, sentinel_nonce)
        sys.stderr.write(f"cairn-blender-worker error: {exc}\n")
        return 1


if __name__ == "__main__":
    sys.exit(main())
