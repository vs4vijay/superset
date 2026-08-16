import planeIconUrl from "renderer/assets/icons/plane-icon.svg";

interface PlaneIconProps {
	className?: string;
}

export function PlaneIcon({ className }: PlaneIconProps) {
	return (
		<img
			src={planeIconUrl}
			alt="Plane"
			className={className}
			draggable={false}
		/>
	);
}
