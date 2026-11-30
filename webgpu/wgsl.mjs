import { computeCode, renderCode } from './shaders.mjs';

const MAX_SS = 3;
const BYTES_PER_SCREEN_PIXEL = MAX_SS * MAX_SS * 4;

let wgslContext = null;
let anchorMapping = false;
let latestAnchor = null;

export function initWebGPU(canvas, container, device) {
    const initialW = Math.max(1, container.clientWidth);
    const initialH = Math.max(1, container.clientHeight);
    canvas.width = initialW;
    canvas.height = initialH;

    const gpuContext = canvas.getContext('webgpu');
    if (!gpuContext) {
        throw new Error('Failed to get WebGPU canvas context');
    }

    const format = navigator.gpu.getPreferredCanvasFormat();
    gpuContext.configure({ device, format });

    const computeModule = device.createShaderModule({ code: computeCode });
    const renderModule = device.createShaderModule({ code: renderCode });

    const maxSupportedPixels = Math.floor(
        Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize) / BYTES_PER_SCREEN_PIXEL
    );
    const monitorPixels = Math.max(1, window.screen.width * window.screen.height);
    const bufferCapacityPixels = Math.min(
        maxSupportedPixels,
        Math.max(initialW * initialH, monitorPixels)
    );

    const uniformsBuffer = device.createBuffer({
        size: 64,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });

    const candidatesBuffer = device.createBuffer({
        size: 1024 * 8,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });

    const bestAnchorBuffer = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    });

    const anchorReadBuffer = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });

    const refOrbitBuffer = device.createBuffer({
        size: 65536 * 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });

    const computePipeline = device.createComputePipeline({
        layout: 'auto',
        compute: {
            module: computeModule,
            entryPoint: 'main'
        }
    });

    const renderPipeline = device.createRenderPipeline({
        layout: 'auto',
        vertex: {
            module: renderModule,
            entryPoint: 'vertex'
        },
        fragment: {
            module: renderModule,
            entryPoint: 'fragment',
            targets: [{ format }]
        }
    });

    const tournamentAPipeline = device.createComputePipeline({
        layout: 'auto',
        compute: {
            module: computeModule,
            entryPoint: 'tournament_a'
        }
    });

    const tournamentBPipeline = device.createComputePipeline({
        layout: 'auto',
        compute: {
            module: computeModule,
            entryPoint: 'tournament_b'
        }
    });

    const screenBuffer = device.createBuffer({
        size: bufferCapacityPixels * BYTES_PER_SCREEN_PIXEL,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });

    const iterBuffer = device.createBuffer({
        size: bufferCapacityPixels * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });

    const computeBindGroup = device.createBindGroup({
        layout: computePipeline.getBindGroupLayout(0),
        entries: [
            { binding: 0, resource: { buffer: screenBuffer } },
            { binding: 1, resource: { buffer: uniformsBuffer } },
            { binding: 3, resource: { buffer: iterBuffer } },
            { binding: 6, resource: { buffer: refOrbitBuffer } }
        ]
    });

    const renderBindGroup = device.createBindGroup({
        layout: renderPipeline.getBindGroupLayout(0),
        entries: [
            { binding: 0, resource: { buffer: screenBuffer } },
            { binding: 1, resource: { buffer: uniformsBuffer } }
        ]
    });

    const tournamentABindGroup = device.createBindGroup({
        layout: tournamentAPipeline.getBindGroupLayout(0),
        entries: [
            { binding: 1, resource: { buffer: uniformsBuffer } },
            { binding: 3, resource: { buffer: iterBuffer } },
            { binding: 4, resource: { buffer: candidatesBuffer } }
        ]
    });

    const tournamentBBindGroup = device.createBindGroup({
        layout: tournamentBPipeline.getBindGroupLayout(0),
        entries: [
            { binding: 1, resource: { buffer: uniformsBuffer } },
            { binding: 3, resource: { buffer: iterBuffer } },
            { binding: 4, resource: { buffer: candidatesBuffer } },
            { binding: 5, resource: { buffer: bestAnchorBuffer } }
        ]
    });

    wgslContext = {
        device,
        canvas,
        gpuContext,
        bufferCapacityPixels,
        tournamentAPipeline,
        tournamentBPipeline,
        computePipeline,
        renderPipeline,
        computeBindGroup,
        renderBindGroup,
        tournamentABindGroup,
        tournamentBBindGroup,
        uniformsBuffer,
        refOrbitBuffer,
        bestAnchorBuffer,
        anchorReadBuffer
    };

    latestAnchor = {
        x: Math.floor(initialW / 2),
        y: Math.floor(initialH / 2),
        iterations: 128
    };

    return bufferCapacityPixels;
}

export async function submitRender(
    uniformData,
    orbit = null,
    scale = 1,
    width = wgslContext.canvas.width,
    height = wgslContext.canvas.height
) {
    if (wgslContext.canvas.width !== width) {
        wgslContext.canvas.width = width;
    }

    if (wgslContext.canvas.height !== height) {
        wgslContext.canvas.height = height;
    }

    if (orbit && orbit.buffer && orbit.byteLength > 0) {
        wgslContext.device.queue.writeBuffer(wgslContext.refOrbitBuffer, 0, orbit.buffer, 0, orbit.byteLength);
    }

    wgslContext.device.queue.writeBuffer(wgslContext.uniformsBuffer, 0, uniformData);
    const commandEncoder = wgslContext.device.createCommandEncoder();

    const perturbPass = commandEncoder.beginComputePass();
    perturbPass.setPipeline(wgslContext.computePipeline);
    perturbPass.setBindGroup(0, wgslContext.computeBindGroup);
    perturbPass.dispatchWorkgroups(Math.ceil(width * scale / 8), Math.ceil(height * scale / 8));
    perturbPass.end();

    const renderPass = commandEncoder.beginRenderPass({
        colorAttachments: [{
            view: wgslContext.gpuContext.getCurrentTexture().createView(),
            loadOp: 'clear',
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            storeOp: 'store'
        }]
    });
    renderPass.setPipeline(wgslContext.renderPipeline);
    renderPass.setBindGroup(0, wgslContext.renderBindGroup);
    renderPass.draw(3);
    renderPass.end();

    const tournamentPass = commandEncoder.beginComputePass();
    tournamentPass.setPipeline(wgslContext.tournamentAPipeline);
    tournamentPass.setBindGroup(0, wgslContext.tournamentABindGroup);
    tournamentPass.dispatchWorkgroups(1024);

    tournamentPass.setPipeline(wgslContext.tournamentBPipeline);
    tournamentPass.setBindGroup(0, wgslContext.tournamentBBindGroup);
    tournamentPass.dispatchWorkgroups(1);
    tournamentPass.end();

    const shouldCopyAnchor = !anchorMapping;
    if (shouldCopyAnchor) {
        commandEncoder.copyBufferToBuffer(
            wgslContext.bestAnchorBuffer, 0,
            wgslContext.anchorReadBuffer, 0,
            16
        );
    }

    wgslContext.device.queue.submit([commandEncoder.finish()]);

    if (shouldCopyAnchor) {
        anchorMapping = true;
        await wgslContext.anchorReadBuffer.mapAsync(GPUMapMode.READ);
        const data = new Uint32Array(wgslContext.anchorReadBuffer.getMappedRange().slice(0));
        wgslContext.anchorReadBuffer.unmap();
        anchorMapping = false;
        latestAnchor = {
            x: data[0],
            y: data[1],
            iterations: data[2]
        };
    }

    return latestAnchor;
}
