import React from 'react';

export const HowItWorksSection: React.FC = () => {
  const steps = [
    {
      index: '01. Perceptual CIELAB Grid',
      title: 'Sample images, GIF frames, or video streams',
      body: 'Static images, decoded GIF frames, and HTML5 video frames are sampled onto a matching canvas grid and converted into CIELAB (L*, a*, b*) color space.',
    },
    {
      index: '02. Temporal Linear Assignment',
      title: 'Rearrange pixels continuously as frames evolve',
      body: 'A Web Worker runs warm-started Jonker-Volgenant linear assignment across frames using Sobel edge salience, so moving videos and GIFs smoothly track changing layouts.',
    },
    {
      index: '03. Client-Side Media Export',
      title: '100% browser-native, zero server uploads',
      body: 'Every output pixel comes directly from Media A. Watch the live canvas transformation in your browser and export directly as PNG, animated GIF, or WebM video.',
    },
  ];

  return (
    <section
      id="how-it-works"
      aria-labelledby="how-it-works-heading"
      className="border-t border-slate-800 pt-12"
    >
      <div className="max-w-2xl">
        <h2
          id="how-it-works-heading"
          className="font-display text-2xl font-bold tracking-tight text-slate-50"
        >
          How Bit-Blend rearranges pixels
        </h2>
        <p className="mt-2 text-sm italic leading-relaxed text-slate-400">
          No alpha blending, no color tinting, and no server processing. Every pixel in the final image came straight from Image A.
        </p>
      </div>

      <div className="mt-8 grid grid-cols-1 gap-8 md:grid-cols-3">
        {steps.map((step) => (
          <div key={step.index} className="border-t border-slate-800 pt-4">
            <div className="text-xs font-medium italic text-sky-400">{step.index}</div>
            <h3 className="mt-1.5 font-display text-base font-semibold text-slate-100">
              {step.title}
            </h3>
            <p className="mt-2 text-sm italic leading-relaxed text-slate-400">
              {step.body}
            </p>
          </div>
        ))}
      </div>
    </section>
  );
};
