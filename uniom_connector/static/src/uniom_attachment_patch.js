/** @odoo-module **/
// Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
// copyright and licensing details.

import { Attachment } from "@mail/core/common/attachment_model";
import { patch } from "@web/core/utils/patch";

/**
 * Guard Odoo's video thumbnail generator against streams/MP4s whose duration
 * is NaN or Infinity (e.g. Rubika/Bale channel clips in Firefox), which
 * otherwise throws an uncaught TypeError on `video.currentTime = video.duration / 2`.
 */
patch(Attachment.prototype, {
    generateVideoThumbnail() {
        return new Promise((resolve) => {
            const video = document.createElement("video");
            video.preload = "metadata";
            video.muted = true;
            video.playsInline = true;
            let settled = false;
            const finish = (value) => {
                if (settled) {
                    return;
                }
                settled = true;
                try {
                    video.removeAttribute("src");
                    video.load();
                } catch {
                    // ignore cleanup errors
                }
                resolve(value || "");
            };
            const capture = () => {
                if (!video.videoWidth || !video.videoHeight) {
                    finish("");
                    return;
                }
                try {
                    const canvas = document.createElement("canvas");
                    const ratio = Math.min(320 / video.videoWidth, 196 / video.videoHeight);
                    const width = Math.max(1, Math.round(video.videoWidth * ratio));
                    const height = Math.max(1, Math.round(video.videoHeight * ratio));
                    canvas.width = width;
                    canvas.height = height;
                    canvas.getContext("2d").drawImage(
                        video,
                        0,
                        0,
                        video.videoWidth,
                        video.videoHeight,
                        0,
                        0,
                        width,
                        height
                    );
                    const thumbnail = canvas
                        .toDataURL("image/jpeg")
                        .replace("data:image/jpeg;base64,", "");
                    finish(thumbnail);
                } catch {
                    finish("");
                }
            };
            video.addEventListener("error", () => finish(""), { once: true });
            video.addEventListener(
                "loadedmetadata",
                () => {
                    if (!video.videoWidth || !video.videoHeight) {
                        finish("");
                        return;
                    }
                    const duration = video.duration;
                    const seekTo =
                        Number.isFinite(duration) && duration > 0
                            ? Math.min(duration / 2, 1.0)
                            : 0;
                    video.addEventListener("seeked", capture, { once: true });
                    try {
                        if (seekTo > 0) {
                            video.currentTime = seekTo;
                        } else if (video.readyState >= 2) {
                            capture();
                        } else {
                            video.addEventListener("loadeddata", capture, { once: true });
                        }
                    } catch {
                        finish("");
                    }
                },
                { once: true }
            );
            video.src = this.defaultSource;
        });
    },
});
