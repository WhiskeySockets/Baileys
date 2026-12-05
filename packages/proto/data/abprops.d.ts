/** AB prop (server-side experiment and config) definitions from WhatsApp Web (WAWebABPropsConfigs). */

export type ABPropType = 'bool' | 'int' | 'float' | 'string'

export interface ABPropDefinition {
	/** The config code the server sends in `<prop config_code=...>`. */
	code: number
	type: ABPropType
	/** Value used before the server sends one. */
	default: boolean | number | string
	/** Default on internal (employee) builds. */
	internalDefault: boolean | number | string
}

/** Prop name -> definition, sorted by name. */
export declare const props: Readonly<Record<string, ABPropDefinition>>

declare const data: { props: typeof props }
export default data
