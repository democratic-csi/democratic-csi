"use strict";

// Raw block volumes on POSIX nodes, using real bind mounts of a loop device.
// Needs root, losetup and findmnt; skipped otherwise.

const test = require("node:test");
const assert = require("node:assert");
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { CsiBaseDriver } = require("../src/driver/index.js");
const { Registry } = require("../src/utils/registry");

const MiB = 1024 * 1024;
const FAILED_PRECONDITION = 9;

function sh(cmd, args) {
  return cp.execFileSync(cmd, args, { encoding: "utf8" }).trim();
}

function skipReason() {
  if (process.platform != "linux" || process.getuid() != 0) {
    return "requires root on linux";
  }
  try {
    sh("losetup", ["--version"]);
    sh("findmnt", ["--version"]);
  } catch (err) {
    return "requires losetup and findmnt";
  }
  return false;
}

// devtmpfs carries whatever name the host mounted /dev with:
// dev, devtmpfs (systemd hosts, e.g. RHEL/RHCOS) or udev (Debian/Ubuntu)
for (const devtmpfsName of ["dev", "devtmpfs", "udev"]) {
  test(
    `raw block volume with /dev mounted as ${devtmpfsName}`,
    { skip: skipReason() },
    async (t) => {
      const work = fs.mkdtempSync(path.join(os.tmpdir(), "dcsi-block-"));
      const cleanup = [];
      t.after(() => {
        const errors = [];

        for (const fn of cleanup.reverse()) {
          try {
            fn();
          } catch (err) {
            errors.push(err);
          }
        }

        if (errors.length) {
          throw new AggregateError(errors, `cleanup failed in ${work}`);
        }

        // Only remove known test files after all mounts are gone.
        for (const file of [
          "publish/pod",
          "publish/other-pod",
          "staging/block_device",
          "volume.img",
          "other.img",
        ]) {
          const name = path.join(work, file);
          if (fs.existsSync(name)) {
            fs.unlinkSync(name);
          }
        }

        for (const dir of ["publish", "staging", "devfs"]) {
          const name = path.join(work, dir);
          if (fs.existsSync(name)) {
            fs.rmdirSync(name);
          }
        }

        fs.rmdirSync(work);
      });

      const newLoopDevice = (name) => {
        const backing = path.join(work, name);
        fs.writeFileSync(backing, "");
        fs.truncateSync(backing, 8 * MiB);
        const loop = sh("losetup", ["--find", "--show", backing]);
        cleanup.push(() => sh("losetup", ["--detach", loop]));
        return { backing, loop };
      };

      const bindDevice = (device, file) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "");
        sh("mount", ["--bind", device, file]);
        cleanup.push(() => sh("umount", [file]));
      };

      const devfs = path.join(work, "devfs");
      fs.mkdirSync(devfs);
      sh("mount", ["-t", "devtmpfs", devtmpfsName, devfs]);
      cleanup.push(() => sh("umount", [devfs]));

      // what NodeStageVolume leaves behind for access_type=block
      const volume = newLoopDevice("volume.img");
      const staging = path.join(work, "staging");
      const devNode = (loop) => path.join(devfs, path.basename(loop));
      bindDevice(devNode(volume.loop), path.join(staging, "block_device"));

      const driver = new CsiBaseDriver(
        { registry: new Registry(), csiVersion: "1.5.0" },
        { service: { node: { capabilities: { rpc: [] } } } },
      );
      const volume_capability = {
        access_type: "block",
        block: {},
        access_mode: { mode: "SINGLE_NODE_WRITER" },
      };
      const publishRequest = (target_path) => ({
        request: {
          volume_id: "vol",
          staging_target_path: staging,
          target_path,
          volume_capability,
          readonly: false,
          volume_context: { node_attach_driver: "iscsi" },
        },
      });

      // kubelet repeats MapPodDevice (NodePublishVolume) whenever a later
      // step such as NodeExpandVolume fails, so publishing must be idempotent
      const target = path.join(work, "publish", "pod");
      cleanup.push(() => sh("umount", [target]));
      await driver.NodePublishVolume(publishRequest(target));
      await driver.NodePublishVolume(publishRequest(target));

      // a different device already present at the target is still rejected
      const other = newLoopDevice("other.img");
      const otherTarget = path.join(work, "publish", "other-pod");
      bindDevice(devNode(other.loop), otherTarget);
      await assert.rejects(
        driver.NodePublishVolume(publishRequest(otherTarget)),
        {
          code: FAILED_PRECONDITION,
        },
      );

      // grow the volume as ControllerExpandVolume does
      fs.truncateSync(volume.backing, 16 * MiB);
      sh("losetup", ["--set-capacity", volume.loop]);

      // for raw block volumes kubelet sends the publish path as volume_path
      const result = await driver.NodeExpandVolume({
        request: {
          volume_id: "vol",
          volume_path: target,
          staging_target_path: staging,
          capacity_range: { required_bytes: 16 * MiB },
          volume_capability,
        },
      });
      assert.strictEqual(Number(result.capacity_bytes), 16 * MiB);

      // same for volume stats
      const stats = await driver.NodeGetVolumeStats({
        request: { volume_id: "vol", volume_path: target },
      });
      assert.strictEqual(Number(stats.usage[0].total), 16 * MiB);
    },
  );
}
