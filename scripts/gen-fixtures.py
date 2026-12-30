"""Write the reference bytes and decoded values the TypeScript codec is tested against.

Everything here is produced by the Python SDK (../ringsdk), which is the
implementation already proven against real rings. Run with the SDK's interpreter:

    ..\\ringsdk\\.venv\\Scripts\\python.exe scripts\\gen-fixtures.py
"""

import json
import subprocess
import sys
from dataclasses import asdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SDK = ROOT.parent / "ringsdk"
sys.path.insert(0, str(SDK))

from ringsdk import codec  # noqa: E402
from ringsdk._proto import _proto_meta  # noqa: E402
from ringsdk._proto import ringv1_pb2 as pb  # noqa: E402
from ringsdk.clock import DeviceClock  # noqa: E402
from ringsdk.types import CustomProfile, ImuConfig, PowerPolicy, TouchConfig  # noqa: E402


def camel(name):
    head, *rest = name.split("_")
    return head + "".join(part.title() for part in rest)


def camel_keys(value):
    if isinstance(value, dict):
        return {camel(k): camel_keys(v) for k, v in value.items()}
    if isinstance(value, list):
        return [camel_keys(v) for v in value]
    return value


def info_case(label, message):
    data = message.SerializeToString()
    model = codec.json_value(codec.info(data, address="AA:BB"))
    model.pop("manufacturer")  # Comes from the Device Information Service, which the app does not read yet.
    model["address"] = model.pop("ble_address")
    return {"label": label, "hex": data.hex(), "expected": camel_keys(model)}


def status_case(label, message):
    data = message.SerializeToString()
    model = codec.json_value(codec.status(data))
    model["uptime_ms"] = round(model.pop("uptime") * 1000)
    model["power"].pop("state")  # Constant "ACTIVE" in the SDK.
    model.pop("power_diagnostics")  # Not ported yet.
    return {"label": label, "hex": data.hex(), "expected": camel_keys(model)}


def imu_case(label, message, config, force_boundary=False):
    data = message.SerializeToString()
    batch = codec.imu(data, config, DeviceClock(), 12.5, force_boundary)
    expected = {
        "tDevUs": batch.t_dev_us,
        "seq": batch.seq,
        "odrHz": batch.odr_hz,
        "streamBoundary": batch.stream_boundary,
        "bootId": batch.boot_id,
        "samples": [
            {"tDevUs": s.t_dev_us, "accelG": list(s.accel_g), "gyroDps": list(s.gyro_dps)}
            for s in batch.samples
        ],
    }
    return {
        "label": label,
        "hex": data.hex(),
        "config": camel_keys(asdict(config)),
        "forceBoundary": force_boundary,
        "expected": expected,
    }


def touch_case(label, message):
    data = message.SerializeToString()
    frame = codec.touch(data, DeviceClock(), 12.5)
    expected = {
        "tDevUs": frame.t_dev_us,
        "active": frame.active,
        "position": frame.position,
        "sensors": list(frame.sensors),
        "bootId": frame.boot_id,
    }
    return {"label": label, "hex": data.hex(), "expected": expected}


def event_case(label, message, expected):
    data = message.SerializeToString()
    kind, _ = codec.event(data)
    assert camel(kind) == expected["kind"], (kind, expected)
    return {"label": label, "hex": data.hex(), "expected": expected}


def command_case(label, req_id, name, values, body):
    """`values` is what ring.py / power.py pass to codec.command; `body` is the app's equivalent."""
    return {"label": label, "reqId": req_id, "body": body, "hex": codec.command(req_id, name, values).hex()}


CAPS = pb.Capabilities(
    odr_hz=[120, 240, 480], accel_fs_g=[2, 4, 8, 16], gyro_fs_dps=[250, 500, 1000, 2000],
    batch_min=1, batch_max=12, profiles=[0, 1, 2, 3, 4], ota=True,
    hard_reset_on_battery=False, ship_on_battery=True,
)

infos = [
    info_case("full", pb.DeviceInfo(
        proto_version=2, serial="0123456789ABCDEF", model="RingV1", hw_revision="v3", fw_version="2.2.7",
        imu=pb.SensorInfo(model="LSM6DSV16X", id=0x70, present=True),
        touch=pb.SensorInfo(model="CAP1206", id=0x67, present=True, electrodes=6),
        caps=CAPS, name="RingV1-戒指", boot_id=0xFEDCBA9876543210,
    )),
    info_case("legacy, no caps, no boot id", pb.DeviceInfo(
        proto_version=1, serial="OLD", model="RingV1", hw_revision="v2", fw_version="1.0.0",
    )),
]

statuses = [
    status_case("2.2.7 charging with supply monitor", pb.DeviceStatus(
        battery_pct=78, charging=True, fw_version="2.2.7", uptime_ms=123456, streaming=True,
        odr_hz=240, accel_fs_g=4, gyro_fs_dps=2000, batch_size=2, profile=1,
        conn_interval_us=15000, conn_latency=0, phy=2,
        power=pb.PowerState(wake_reason=1, last_off_reason=0, has_last_off=True),
        vin_present=True, charge_done=False, drops=3,
        supply_monitor=pb.SupplyMonitor(supply_mv=1798, supply_valid=True, pmic_valid=True),
        touch_config=pb.TouchConfig(enter_threshold=180, hold_threshold=140, noise_floor=50,
                                    release_ms=40, sensitivity=3),
        boot_id=0x0000000000ABCDEF,
    )),
    status_case("2.2.9 with per-electrode touch tuning", pb.DeviceStatus(
        battery_pct=61, fw_version="2.2.9-sdk", uptime_ms=42, odr_hz=240, accel_fs_g=4,
        gyro_fs_dps=2000, batch_size=2, conn_interval_us=397500, conn_latency=4, phy=2,
        touch_config=pb.TouchConfig(enter_threshold=128, hold_threshold=89, noise_floor=32,
                                    release_ms=40, sensitivity=2,
                                    electrode_sensitivity_offset=[-1, -1, 0, 0, 0, 1],
                                    electrode_gain_pct=[222, 100, 125, 100, 25, 400]),
    )),
    status_case("2.2.6 placeholder percent", pb.DeviceStatus(
        battery_pct=100, fw_version="2.2.6", uptime_ms=5, odr_hz=240, accel_fs_g=4,
        gyro_fs_dps=2000, batch_size=2, conn_interval_us=397500, conn_latency=4, phy=2,
    )),
    status_case("2.2.7 no estimate, empty supply monitor", pb.DeviceStatus(
        battery_pct=0, fw_version="2.2.7", supply_monitor=pb.SupplyMonitor(),
        odr_hz=480, accel_fs_g=16, gyro_fs_dps=250, batch_size=12, profile=2,
        conn_interval_us=30000, phy=1,
    )),
    status_case("2.3.0 over-range percent, low battery, shipped", pb.DeviceStatus(
        battery_pct=250, fw_version="2.3.0-rc1", uptime_ms=2**40,
        supply_monitor=pb.SupplyMonitor(pmic_valid=True, pmic_uvlo=True, low=True, warning_sources=2),
        power=pb.PowerState(wake_reason=3, last_off_reason=1, has_last_off=True),
        odr_hz=120, accel_fs_g=2, gyro_fs_dps=500, batch_size=1, profile=4,
        conn_interval_us=7500, conn_latency=2, phy=2, charge_done=True,
    )),
    status_case("unparseable version, reset without off record", pb.DeviceStatus(
        battery_pct=55, fw_version="dev", power=pb.PowerState(wake_reason=4, last_off_reason=2),
    )),
]

SAMPLES = [
    pb.ImuSample(ax=100, ay=-200, az=8192, gx=-1, gy=32767, gz=-32768),
    pb.ImuSample(ax=-32768, ay=32767, az=0, gx=143, gy=-143, gz=7),
    pb.ImuSample(ax=1, ay=2, az=3, gx=4, gy=5, gz=6),
]

imus = [
    imu_case("nominal spacing", pb.ImuBatch(
        odr_hz=240, seq=7, samples=SAMPLES, t_dev_us=1_000_000, boot_id=0x1122334455667788,
    ), ImuConfig()),
    imu_case("calibrated spacing, boundary", pb.ImuBatch(
        odr_hz=480, seq=4_000_000_000, samples=SAMPLES, t_dev_us=9_007_199_254_000_000,
        stream_boundary=True, sample_period_us=2083.7, boot_id=1,
    ), ImuConfig(480, 16, 250, 12)),
    imu_case("forced boundary after reconnect", pb.ImuBatch(
        odr_hz=120, seq=1, samples=SAMPLES[:1], t_dev_us=42, boot_id=2,
    ), ImuConfig(120, 2, 500, 1), force_boundary=True),
    # i * period lands exactly on .5: Python rounds those to the even integer.
    imu_case("half-way spacing", pb.ImuBatch(
        odr_hz=240, seq=3, samples=SAMPLES + SAMPLES[:1], t_dev_us=10, sample_period_us=2500.5, boot_id=4,
    ), ImuConfig()),
    imu_case("8 g / 1000 dps", pb.ImuBatch(
        odr_hz=240, seq=2, samples=SAMPLES, t_dev_us=5, boot_id=3,
    ), ImuConfig(240, 8, 1000, 3)),
]

touches = [
    touch_case("touching", pb.TouchFrame(
        active=True, position=437, sensors=[3, 40, 180, 95, -4, 0], t_dev_us=777, boot_id=0xAB,
    )),
    touch_case("released", pb.TouchFrame(active=False, position=-1, sensors=[0, 0, 0, 0, 0, 0], t_dev_us=778)),
    touch_case("active without position", pb.TouchFrame(active=True, position=-1, sensors=[9], t_dev_us=779)),
    touch_case("left edge", pb.TouchFrame(active=True, position=0, sensors=[200, 1, 0, 0, 0, 0], t_dev_us=780)),
]

events = [
    event_case("ack ok", pb.Event(ack=pb.Ack(req_id=5)),
               {"kind": "ack", "reqId": 5, "status": 0, "detail": ""}),
    event_case("ack range error", pb.Event(ack=pb.Ack(req_id=4294967295, status=4, detail="odr")),
               {"kind": "ack", "reqId": 4294967295, "status": 4, "detail": "odr"}),
    event_case("log", pb.Event(log=pb.LogMessage(level=2, t_ms=99, text="vdd droop")),
               {"kind": "log", "log": {"level": 2, "tMs": 99, "text": "vdd droop"}}),
    # ring.py:608 turns ci_actual into milliseconds with * 1.25.
    event_case("profile applied", pb.Event(profile_applied=pb.ProfileApplied(
        profile=1, ci_actual=12, latency_actual=0, phy_actual=2, req_id=9)),
        {"kind": "profileApplied", "reqId": 9, "profile": 1,
         "link": {"connIntervalMs": 12 * 1.25, "latency": 0, "phy": 2}}),
    event_case("profile applied, idle", pb.Event(profile_applied=pb.ProfileApplied(
        profile=0, ci_actual=318, latency_actual=4, phy_actual=1, req_id=0)),
        {"kind": "profileApplied", "reqId": 0, "profile": 0,
         "link": {"connIntervalMs": 318 * 1.25, "latency": 4, "phy": 1}}),
    event_case("time reply", pb.Event(time_reply=pb.TimeReply(
        req_id=3, t_dev_us=1000, t_dev_tx_us=1180, boot_id=0xDEADBEEF)),
        {"kind": "timeReply", "reqId": 3, "tDevUs": 1000, "tDevTxUs": 1180,
         "bootId": f"{0xDEADBEEF:016x}"}),
]

imu_config = ImuConfig(480, 8, 1000, 12)
custom = CustomProfile(batch_size=4, ci_min=6, ci_max=24, latency=3, phy=1, on_tx_full=1,
                       buffer_ms=250, motion_gate_dps=15)
custom_default = CustomProfile()
policy = PowerPolicy(idle_timeout_s=1800, wake_on_touch=True, wake_on_motion=False, low_battery_standby=True)
policy_zero = PowerPolicy(idle_timeout_s=0, wake_on_touch=False, wake_on_motion=True, low_battery_standby=False)
touch_config = TouchConfig(enter_threshold=200, hold_threshold=150, noise_floor=30, release_ms=60, sensitivity=2)
touch_electrodes = TouchConfig(enter_threshold=128, hold_threshold=89, noise_floor=32, release_ms=40, sensitivity=2,
                               electrode_sensitivity_offset=(-1, -1, 0, 0, 0, 1),
                               electrode_gain_pct=(222, 100, 125, 100, 25, 400))

commands = [
    command_case("start_stream", 1, "start_stream", None, {"kind": "startStream"}),
    command_case("stop_stream", 2, "stop_stream", None, {"kind": "stopStream"}),
    command_case("get_device_status", 3, "get_device_status", None, {"kind": "getDeviceStatus"}),
    command_case("get_device_time", 4294967295, "get_device_time", None, {"kind": "getDeviceTime"}),
    command_case("set_imu_config", 5, "set_imu_config", asdict(imu_config),
                 {"kind": "setImuConfig", "config": camel_keys(asdict(imu_config))}),
    command_case("set_stream_profile idle", 6, "set_stream_profile", {"profile": 0},
                 {"kind": "setStreamProfile", "profile": 0}),
    command_case("set_stream_profile record", 7, "set_stream_profile", {"profile": 2},
                 {"kind": "setStreamProfile", "profile": 2}),
    command_case("set_stream_profile custom", 8, "set_stream_profile",
                 {"custom": asdict(custom), "profile": 4},
                 {"kind": "setStreamProfile", "profile": 4, "custom": camel_keys(asdict(custom))}),
    command_case("set_stream_profile custom defaults", 9, "set_stream_profile",
                 {"custom": asdict(custom_default), "profile": 4},
                 {"kind": "setStreamProfile", "profile": 4, "custom": camel_keys(asdict(custom_default))}),
    command_case("set_device_name", 10, "set_device_name", {"name": "我的戒指 R1"},
                 {"kind": "setDeviceName", "name": "我的戒指 R1"}),
    command_case("power standby", 11, "power", {"action": 0}, {"kind": "power", "action": 0}),
    command_case("power ship", 12, "power", {"action": 1}, {"kind": "power", "action": 1}),
    command_case("power reboot soft", 13, "power", {"action": 2}, {"kind": "power", "action": 2}),
    command_case("power reboot hard", 14, "power", {"action": 3}, {"kind": "power", "action": 3}),
    command_case("set_power_policy", 15, "set_power_policy", asdict(policy),
                 {"kind": "setPowerPolicy", "policy": camel_keys(asdict(policy))}),
    command_case("set_power_policy zeros", 16, "set_power_policy", asdict(policy_zero),
                 {"kind": "setPowerPolicy", "policy": camel_keys(asdict(policy_zero))}),
    command_case("set_touch_config", 17, "set_touch_config", asdict(touch_config),
                 {"kind": "setTouchConfig", "config": camel_keys(asdict(touch_config))}),
    command_case("set_touch_config per electrode", 19, "set_touch_config", asdict(touch_electrodes),
                 {"kind": "setTouchConfig", "config": camel_keys(asdict(touch_electrodes))}),
    command_case("recalibrate_touch", 18, "recalibrate_touch", None, {"kind": "recalibrateTouch"}),
]


def git_head(path):
    try:
        return subprocess.run(["git", "-C", str(path), "rev-parse", "HEAD"],
                              capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None


out = ROOT / "packages" / "core" / "test" / "fixtures" / "golden.json"
out.parent.mkdir(parents=True, exist_ok=True)
out.write_text(json.dumps({
    "source": {
        "generator": "scripts/gen-fixtures.py",
        "sdkCommit": git_head(SDK),
        "schemaSha256": _proto_meta.SCHEMA_SHA256,
    },
    "commands": commands,
    "info": infos,
    "status": statuses,
    "imu": imus,
    "touch": touches,
    "events": events,
}, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
print(f"wrote {out.relative_to(ROOT)}: {len(commands)} commands, {len(infos)} info, {len(statuses)} status, "
      f"{len(imus)} imu, {len(touches)} touch, {len(events)} events")
