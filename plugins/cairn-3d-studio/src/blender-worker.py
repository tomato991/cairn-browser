# SPDX-License-Identifier: MIT
# Clean-room Blender background worker for @cairn/3d-studio.
# Communicates strictly via structured JSON payload files over process boundaries.

import json
import os
import sys

JSON_START = "CAIRN_BLENDER_JSON_START"
JSON_END = "CAIRN_BLENDER_JSON_END"
MAX_SCENE_OBJECTS = 500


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
    bpy.ops.wm.save_as_mainfile(filepath=blend_path)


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
    enum_items = scene.render.bl_rna.properties["engine"].enum_items
    available = {item.identifier for item in enum_items}

    if requested_engine == "EEVEE":
        if "BLENDER_EEVEE_NEXT" in available:
            return "BLENDER_EEVEE_NEXT"
        if "BLENDER_EEVEE" in available:
            return "BLENDER_EEVEE"
    elif requested_engine == "WORKBENCH":
        if "BLENDER_WORKBENCH" in available:
            return "BLENDER_WORKBENCH"
    elif requested_engine == "CYCLES":
        if "CYCLES" in available:
            return "CYCLES"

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


ACTION_HANDLERS = {
    "scene_info": handle_scene_info,
    "create_primitive": handle_create_primitive,
    "transform": handle_transform,
    "assign_pbr": handle_assign_pbr,
    "export_glb": handle_export_glb,
    "render_preview": handle_render_preview,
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
